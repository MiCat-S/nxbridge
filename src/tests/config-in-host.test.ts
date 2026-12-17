import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { InHostConfiguration, configurationArguments, type ConfigurationSession } from '../config/config-in-host.js';
import { loadBridgeConfig, writeConfiguration } from '../config/configuration.js';
import { CONFIG_FIELDS } from '../config/config-schema.js';
import { ConfigurationReload } from '../config/config-reload.js';
import {configurationCommand} from '../app/commands/config-command.js';
import {modelError} from '../integration/mcp/model-error.js';
import { Broker } from '../broker/coordinator.js';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import {composerAuthority} from './support/composer.js';
import type {Actor} from '../types.js';

const session=(host:'claude'|'codex',id='root',window='123:generation',memberId=host+':'+window):ConfigurationSession=>({host,sessionId:id,memberId,window});
function makeProposal(service:InHostConfiguration,who:ConfigurationSession,input:unknown):any{
  const shown=service.model(who,input) as any,hidden=service.pending(who) as any,token=/confirm ([a-f0-9]{16})$/.exec(hidden.confirmation)![1]!;
  assert.equal(shown.token,undefined);assert.ok(!JSON.stringify(shown).includes(token),'模型结果不能包含确认码');return{...shown,token,confirmation:hidden.confirmation};
}

test('手写配置有误时，终端、窗口和模型拒绝修改，指明原文件、行与键，改好后可重试',async t=>{
  const home=temporary(t),user=path.join(home,'config.toml'),managed=path.join(home,'config.managed.toml');
  const service=new InHostConfiguration(home),who=session('claude'),key='questions.timeout_ms';
  const terminal={origin:{pid:7,procStart:'10',tty:true as const},ancestry:async()=>({ancestors:[{pid:7,parentPid:0,name:'xonsh',startedAt:'10'}],complete:true,reason:'root'})};
  writeConfiguration(home,[{key,value:150}],'terminal');
  const saved=readFileSync(managed,'utf8');
  for(const line of ['args=["--resume=秘密"]','args=["未闭合秘密']){
    const raw='\ufeff# 私密备注\r\n\r\n[hosts.claude]\r\n'+line+'\r\n';
    writeFileSync(user,raw,'utf8');
    const check=(error:unknown)=>{
      const detail=error as {code:string;message:string;configLocation:unknown};
      assert.equal(detail.code,'invalid_config');
      assert.deepEqual(detail.configLocation,{file:'config.toml',line:4,key:'hosts.claude.args'});
      assert.match(detail.message,/^未保存：config\.toml 第 4 行 hosts\.claude\.args 有误（.*(?:--resume|TOML).*）。先改正这一行，再运行这条命令。$/);
      const text=modelError(error).message;
      assert.match(text,/Nothing saved.*config\.toml.*line 4.*hosts\.claude\.args.*(?:--resume|TOML).*fix.*retry/i);
      assert.doesNotMatch(detail.message+text,/秘密|私密备注|:4:\d+|config\.managed\.toml/);
      assert.ok(!text.includes(home));return true;
    };
    for(const args of [['set',key,'250'],['unset',key]]){
      await assert.rejects(configurationCommand(home,args,terminal),check);
      assert.throws(()=>service.human(who,args),check);
    }
    for(const request of [{action:'set',key,value:250},{action:'unset',key},{action:'propose',edits:[{key:'hosts.agy.args',value:['--verbose']}]}])
      assert.throws(()=>service.model(who,request),check);
    assert.throws(()=>service.pending(who),{code:'config_proposal_missing'});
    assert.equal(readFileSync(user,'utf8'),raw);assert.equal(readFileSync(managed,'utf8'),saved);
  }
  writeFileSync(user,'[hosts.claude]\nargs=[]\n');
  service.model(who,{action:'set',key,value:250});assert.equal(loadBridgeConfig(home).questionTimeoutMs,250);
});
test('双端模型安全写入直接生效，敏感项只生成精确差异，原生确认单次提交',t=>{
  for(const host of ['claude','codex'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host);
    service.model(who,{action:'set',key:'questions.timeout_ms',value:450});assert.equal(loadBridgeConfig(home).questionTimeoutMs,450);
    const proposed=makeProposal(service,who,{action:'set',key:'collaboration.implicit',value:'never'});
    assert.equal(loadBridgeConfig(home).implicit,'on-demand');assert.deepEqual(proposed.diff,[{key:'collaboration.implicit',operation:'set',before:'on-demand',after:'never',managedValue:'never'}]);
    assert.match(proposed.confirmation,/nxbridge config confirm [a-f0-9]{16}$/);
    assert.throws(()=>service.pending(session(host,'other')),error=>{
      assert.match(String(error),new RegExp((host==='claude'?'Claude':'Codex')+' 窗口.*nxbridge config pending'));
      assert.doesNotMatch(String(error),/root/);return true;
    });
    assert.throws(()=>service.model(who,{action:'confirm',token:proposed.token}));
    for(const foreign of [session(host,'other'),session(host,'root','124:generation'),session(host==='codex'?'claude':'codex')])assert.throws(()=>service.confirm(foreign,proposed.token),{code:'config_confirmation_invalid'});
    service.confirm(who,proposed.token);assert.equal(loadBridgeConfig(home).implicit,'never');assert.throws(()=>service.confirm(who,proposed.token),{code:'config_confirmation_invalid'});
    const audit=readFileSync(path.join(home,'config-last-change.json'),'utf8');assert.equal(JSON.parse(audit).origin,host+'-user');assert.doesNotMatch(audit,new RegExp(proposed.token));
    service.model(who,{action:'unset',key:'questions.timeout_ms'});assert.equal(loadBridgeConfig(home).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
  }
});

test('后台成员的默认模型经确认后写回 partners 配置，手写值仍受保护',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('claude');
  const key='partners.codex.model',file=path.join(home,'config.managed.toml');
  const original='[partners.codex]\nmodel="old"\n';
  writeFileSync(file,original,'utf8');
  const proposal=makeProposal(service,who,{action:'propose',edits:[{key,value:'new'}]});
  assert.deepEqual(proposal.diff,[{key,operation:'set',before:'old',after:'new',managedValue:'new'}]);
  assert.equal(readFileSync(file,'utf8'),original);
  service.confirm(who,proposal.token);
  const entry=service.model(who,{action:'get',key}) as any;
  assert.equal(entry.key,key);assert.equal(entry.value,'new');
  assert.equal((service.model(who,{action:'list'}) as any).partner_defaults.codex.profile.model,'new');
  const reset=makeProposal(service,who,{action:'unset',key});
  assert.equal(reset.status,'needs_confirmation');service.confirm(who,reset.token);
  assert.equal(loadBridgeConfig(home).partnerProfiles?.codex?.model,undefined);
  writeFileSync(path.join(home,'config.toml'),original,'utf8');
  assert.match((service.human(who,['get',key]) as any).text,/partners\.codex\.model = old（手写 config\.toml/);
  assert.throws(()=>service.model(who,{action:'set',key,value:'other'}),{code:'config_user_override'});
  assert.throws(()=>service.human(who,['unset',key]),{code:'config_user_override'});
});

test('SDK 用户提示默认关闭，模型只能提案，开启和恢复默认均由用户确认',t=>{
  const key='hosts.claude.sdk_user_prompt';
  for(const host of ['claude','codex'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host);
    const entry=service.model(who,{action:'get',key}) as any;
    assert.equal(entry.value,false);assert.equal(entry.safe,false);
    const enable=makeProposal(service,who,{action:'set',key,value:true});
    assert.equal(enable.status,'needs_confirmation');assert.equal(loadBridgeConfig(home).claudeSdkUserPrompt,false);
    service.confirm(who,enable.token);assert.equal(loadBridgeConfig(home).claudeSdkUserPrompt,true);
    const reset=makeProposal(service,who,{action:'unset',key});
    assert.equal(reset.status,'needs_confirmation');assert.equal(loadBridgeConfig(home).claudeSdkUserPrompt,true);
    service.confirm(who,reset.token);assert.equal(loadBridgeConfig(home).claudeSdkUserPrompt,false);
    for(const value of ['true',1,null])assert.throws(()=>service.model(who,{action:'set',key,value}),{code:'invalid_config'});
    service.human(who,['set',key,'true']);assert.equal(loadBridgeConfig(home).claudeSdkUserPrompt,true);
  }
});

test('宿主全局开关只能提案，模型不能启用被关闭的宿主或直接停掉其他宿主',t=>{
  for(const host of ['claude','codex'] as const)for(const target of ['claude','codex','agy'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host),key=`hosts.${target}.enabled`;
    const disable=makeProposal(service,who,{action:'set',key,value:false});
    assert.equal(disable.status,'needs_confirmation');assert.notEqual(loadBridgeConfig(home).enabledHosts?.[target],false);
    service.confirm(who,disable.token);assert.equal(loadBridgeConfig(home).enabledHosts?.[target],false);
    const enable=makeProposal(service,who,{action:'set',key,value:true});
    assert.equal(enable.status,'needs_confirmation');assert.equal(loadBridgeConfig(home).enabledHosts?.[target],false);
    service.confirm(who,enable.token);assert.equal(loadBridgeConfig(home).enabledHosts?.[target],true);
  }
});

test('双端同步提醒配置默认三十分钟，允许安全关闭和恢复，拒绝无效分钟',t=>{
  for(const host of ['claude','codex'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host);
    assert.equal(loadBridgeConfig(home).syncTipMinutes,30);
    assert.equal((service.model(who,{action:'set',key:'collaboration.sync_tip_minutes',value:0}) as any).status,undefined);
    assert.equal(loadBridgeConfig(home).syncTipMinutes,0);
    for(const value of [-1,.5,'30'])assert.throws(()=>service.model(who,{action:'set',key:'collaboration.sync_tip_minutes',value}),{code:'invalid_config'});
    service.model(who,{action:'unset',key:'collaboration.sync_tip_minutes'});assert.equal(loadBridgeConfig(home).syncTipMinutes,30);
  }
});

test('双端空闲提醒默认五分钟，模型可安全关闭和恢复，拒绝无效分钟',t=>{
  for(const host of ['claude','codex'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host);
    assert.equal(loadBridgeConfig(home).idleNoticeMinutes,5);
    service.model(who,{action:'set',key:'collaboration.idle_notice_minutes',value:0});assert.equal(loadBridgeConfig(home).idleNoticeMinutes,0);
    for(const value of [-1,.5,'2'])assert.throws(()=>service.model(who,{action:'set',key:'collaboration.idle_notice_minutes',value}),{code:'invalid_config'});
    service.model(who,{action:'unset',key:'collaboration.idle_notice_minutes'});assert.equal(loadBridgeConfig(home).idleNoticeMinutes,5);
  }
});

test('双端模型修改留存只能提案，原生用户仍可明确选择严格的留存限制',t=>{
  for(const host of ['claude','codex'] as const){
    const home=temporary(t),service=new InHostConfiguration(home),who=session(host);
    const retention=(service.model(who,{action:'list'}) as any).entries.filter((entry:any)=>entry.key.startsWith('retention.'));
    assert.equal(retention.length,Object.keys(DEFAULT_CONFIG.retention!).length);
    assert.ok(retention.every((entry:any)=>entry.safe===false&&entry.editable));
    for(const field of CONFIG_FIELDS.filter(field=>field.key.startsWith('retention.'))){
      const proposed=makeProposal(service,who,{action:'set',key:field.key,value:1});
      assert.equal(proposed.status,'needs_confirmation');assert.equal(proposed.diff[0].after,1);
      assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
    }
    const key='retention.history_max_age_ms',proposal=makeProposal(service,who,{action:'set',key,value:1});
    service.confirm(who,proposal.token);assert.equal(loadBridgeConfig(home).retention!.historyMaxAgeMs,1);
    const unset=makeProposal(service,who,{action:'unset',key});
    assert.equal(loadBridgeConfig(home).retention!.historyMaxAgeMs,1);
    service.confirm(who,unset.token);assert.equal(loadBridgeConfig(home).retention!.historyMaxAgeMs,DEFAULT_CONFIG.retention!.historyMaxAgeMs);
    service.human(who,['set','retention.maintenance_interval_ms','1']);
    assert.equal(loadBridgeConfig(home).retention!.maintenanceIntervalMs,1);
  }
});

test('模型 set 必须提供值，显式 unset 与提案中的删除仍分别生效',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('claude'),key='questions.timeout_ms';
  service.model(who,{action:'set',key,value:450});
  const file=path.join(home,'config.managed.toml'),before=readFileSync(file,'utf8');
  for(const input of [{action:'set',key},{action:'set',key,value:undefined}]){
    assert.throws(()=>service.model(who,input),/set 需要提供 value/);
    assert.equal(readFileSync(file,'utf8'),before);
  }
  const proposal=makeProposal(service,who,{action:'propose',edits:[{key}]});
  assert.equal(proposal.diff[0].operation,'unset');assert.equal(loadBridgeConfig(home).questionTimeoutMs,450);
  service.confirm(who,proposal.token);assert.equal(loadBridgeConfig(home).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
  service.model(who,{action:'set',key,value:450});service.model(who,{action:'unset',key});
  assert.equal(loadBridgeConfig(home).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
});

test('过期、替换、结束和协调器重启使提案失效；文件变化整批拒绝且不覆盖',t=>{
  const home=temporary(t);let now=100;const service=new InHostConfiguration(home,()=>now),who=session('codex');
  const propose=()=>makeProposal(service,who,{action:'propose',edits:[{key:'collaboration.implicit',value:'never'},{key:'questions.timeout_ms',value:123}]});
  const expired=propose();now+=600000;assert.throws(()=>service.confirm(who,expired.token),{code:'config_confirmation_invalid'});
  const first=propose(),second=propose();assert.throws(()=>service.confirm(who,first.token),{code:'config_confirmation_invalid'});service.cancel(who.memberId);assert.throws(()=>service.confirm(who,second.token),{code:'config_confirmation_invalid'});
  const restart=propose();assert.throws(()=>new InHostConfiguration(home,()=>now).confirm(who,restart.token),{code:'config_confirmation_invalid'});
  for(const filename of ['config.managed.toml','config.toml']){
    const proposal=propose(),file=path.join(home,filename);writeFileSync(file,'# 用户另行修改\n','utf8');
    assert.throws(()=>service.confirm(who,proposal.token),{code:'config_changed'});assert.equal(readFileSync(file,'utf8'),'# 用户另行修改\n');assert.equal(loadBridgeConfig(home).implicit,'on-demand');
    assert.throws(()=>service.confirm(who,proposal.token),{code:'config_confirmation_invalid'});
  }
  const proposal=propose();writeConfiguration(home,[{key:'retention.max_events',value:10}],'terminal');assert.throws(()=>service.confirm(who,proposal.token),{code:'config_changed'});assert.equal(loadBridgeConfig(home).retention!.maxEvents,10);
});

test('首次配置提案不会覆盖等待确认期间新出现的旧版配置',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('codex');
  const proposal=makeProposal(service,who,{action:'set',key:'collaboration.implicit',value:'never'});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({questionTimeoutMs:360}),'utf8');
  assert.throws(()=>service.confirm(who,proposal.token),{code:'config_changed'});
  assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  assert.equal(loadBridgeConfig(home).questionTimeoutMs,360);
});

test('原生命令允许敏感写入但不改用户 TOML，非法批次不写入，秘密不进入模型差异',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('claude');
  assert.deepEqual(configurationArguments('set hosts.codex.command ["程序", "带 空格", ""]'),['set','hosts.codex.command','["程序", "带 空格", ""]']);
  service.human(who,configurationArguments('set collaboration.implicit never'));assert.equal(loadBridgeConfig(home).implicit,'never');
  assert.throws(()=>service.model(who,{action:'propose',edits:[{key:'collaboration.implicit',value:'on-demand'},{key:'questions.timeout_ms',value:0}]}));assert.equal(loadBridgeConfig(home).implicit,'never');
  const command=makeProposal(service,who,{action:'set',key:'hosts.codex.command',value:['程序','--token','不能展示']});assert.doesNotMatch(JSON.stringify(command),/不能展示/);service.human(who,['confirm',command.token]);assert.deepEqual(loadBridgeConfig(home).codexCommand,['程序','--token','不能展示']);
  const user=path.join(home,'config.toml'),raw='\ufeff# 用户文件\r\n[collaboration]\r\nimplicit="never"\r\n';writeFileSync(user,raw,'utf8');
  assert.throws(()=>service.human(who,['unset','collaboration.implicit']),{code:'config_user_override'});assert.equal(readFileSync(user,'utf8'),raw);
  assert.equal(existsSync(path.join(home,'config.json')),false);
});

test('协调器仅根窗口可信确认入口可提交，模型参数与子代理不能伪造；两类 Codex 所有者一致',async t=>{
  for(const owner of ['user','nxbridge'] as const){
    const home=temporary(t),store=new Store(':memory:'),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,{...DEFAULT_CONFIG},{codex,claude} as any,home);
    t.after(async()=>{await broker.stop();store.close();});
    const root=store.register(registration('codex','root'));store.updatePeer(root.id,{owner});
    const actor={host:'codex',sessionId:'root',callId:'config'};
    const propose=async()=>{const shown:any=await broker.dispatch('config.model',{actor,input:{action:'set',key:'collaboration.implicit',value:'never'}}),hidden:any=broker.configuration!.pending(session('codex','root',`${process.pid}:test`,root.id));return{...shown,token:/confirm ([a-f0-9]{16})$/.exec(hidden.confirmation)![1]};};
    const proposed=await propose(),prompt='nxbridge config confirm '+proposed.token,context_key=`${process.pid}:test:root`;
    const hook={session_id:'root',hook_event_name:'UserPromptSubmit',context_key,prompt};
    const blocked=async(fields:object)=>{
      const result=await broker.dispatch('hook',{...hook,...fields}) as any;
      assert.equal(result.decision,'block');assert.equal(result.hookSpecificOutput,undefined);
      assert.ok(!JSON.stringify(result).includes(proposed.token));
    };
    await blocked({context_key:`${process.pid}:test:foreign.jsonl`});
    assert.equal(loadBridgeConfig(home).implicit,'on-demand');
    await broker.dispatch('hook',{session_id:'root',hook_event_name:'SessionStart',source:'startup',context_key});
    for(const fields of [{agent_id:'child'},{agent_transcript_path:'child.jsonl'},{agent_type:'worker'},
      {source:'tool'},{context_key:'other-process:root-transcript'},{nxbridge_rule_output_started_at:Date.now()+60000},
      {prompt:'NXBRIDGE config confirm '+proposed.token},{prompt:prompt+' 多余内容'}])await blocked(fields);
    assert.equal(loadBridgeConfig(home).implicit,'on-demand');
    const pending=await broker.dispatch('hook',{...hook,prompt:'nxbridge config pending'}) as any;
    assert.equal(pending.decision,'block');assert.ok(pending.reason.includes(proposed.token));
    assert.equal(pending.hookSpecificOutput,undefined);
    await assert.rejects(broker.dispatch('config.model',{actor,input:{action:'confirm',token:proposed.token}}));
    const child=store.register(registration('codex','child',{kind:'subagent',parentId:'root'}));
    await assert.rejects(broker.dispatch('config.model',{actor:{...actor,sessionId:child.sessionId},input:{action:'set',key:'questions.timeout_ms',value:12}}),{code:'subagent_denied'});
    assert.match((await broker.dispatch('hook',hook) as any).reason,/保存成功/);assert.equal(loadBridgeConfig(home).implicit,'never');assert.equal(broker.config.implicit,'never');assert.equal(DEFAULT_CONFIG.implicit,'on-demand');
    assert.match((await broker.dispatch('hook',hook) as any).reason,/已使用/);
    const next=await propose();await broker.dispatch('hook',{session_id:'root',hook_event_name:'SessionEnd',context_key});
    const ended=await broker.dispatch('hook',{...hook,prompt:'nxbridge config confirm '+next.token}) as any;
    assert.equal(ended.decision,'block');assert.match(ended.reason,/窗口状态刚刚变化.*命令没有执行|已过期/);
    assert.ok(!JSON.stringify(ended).includes(next.token));
  }
});

test('App Server 无进程字段时使用原生 MCP 的独立证据，不覆盖路由或父链',async t=>{
  const home=temporary(t),store=new Store(':memory:'),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as any,home);
  t.after(async()=>{await broker.stop();store.close();});
  const direct=registration('codex','root');direct.endpoint.pid=null;direct.endpoint.procStart=null;
  const root=store.register(direct),actor={host:'codex',sessionId:'root',callId:'config'};
  await assert.rejects(broker.dispatch('config.model',{actor,input:{action:'list'}}),{code:'config_context_unverified'});
  const embedded=registration('codex','root',{kind:'unknown',endpoint:{mode:'embedded',address:'',epoch:'native',pid:process.pid,procStart:'native-generation'}});
  await broker.dispatch('mcp.register',embedded);
  const proposed:any=await broker.dispatch('config.model',{actor,input:{action:'set',key:'collaboration.implicit',value:'never'}});
  assert.equal(proposed.status,'needs_confirmation');assert.deepEqual(store.endpoint(root.id),{...direct.endpoint,native:{pid:process.pid,procStart:'native-generation'},peerId:root.id,active:true,seenAt:store.endpoint(root.id)!.seenAt});assert.equal(store.peer(root.id).kind,'root');

  codex.emit('register',direct);assert.ok((broker.configuration!.pending(session('codex','root',`${process.pid}:native-generation`,root.id)) as any).confirmation);
  store.deactivate(root.id);codex.emit('register',{...direct,endpoint:{...direct.endpoint,epoch:'new-server'}});
  await assert.rejects(broker.dispatch('config.model',{actor,input:{action:'list'}}),{code:'config_context_unverified'});
});

test('Claude 上下文结束、轮换或离线时撤销该成员的提案，同会话的其他窗口可继续确认',async t=>{
  const home=temporary(t),store=new Store(':memory:'),broker=new Broker(store,{...DEFAULT_CONFIG},{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home);
  t.after(async()=>{await broker.stop();store.close();});
  const native=(name:string)=>({...registration('claude','shared'),endpoint:{...registration('claude','shared').endpoint,address:name,epoch:name,procStart:name,configHome:home}});
  const first=native('first'),a=store.register(first),b=store.register(native('second'));
  assert.notEqual(a.id,b.id);
  const actor=(memberId:string)=>{const binding=store.bindings.current(memberId)!;return{host:'claude',sessionId:binding.sessionId,memberId,callId:'config',binding:{key:binding.key,epoch:binding.epoch}};};
  const propose=async(memberId:string,generation:string)=>{
    await broker.dispatch('config.model',{actor:actor(memberId),input:{action:'set',key:'collaboration.implicit',value:'never'}});
    const hidden=broker.configuration.pending(session('claude','shared',`${process.pid}:${generation}`,memberId)) as {confirmation:string};
    return hidden.confirmation.split(' ').at(-1)!;
  };
  const confirm=async(memberId:string,token:string)=>broker.dispatch('config.human',{...await composerAuthority(broker,actor(memberId) as Actor),origin:'composer',args:['confirm',token]});
  const ended=await propose(a.id,'first'),other=await propose(b.id,'second');
  assert.deepEqual(await broker.dispatch('context.end',{actor:actor(a.id),reason:'reset'}),{ended:true});
  store.register({...first,contextStart:true});
  await assert.rejects(confirm(a.id,ended),{code:'config_confirmation_invalid'});
  const rotated=await propose(a.id,'first');
  store.register({...first,sessionId:'next',contextStart:true});store.register({...first,contextStart:true});
  await assert.rejects(confirm(a.id,rotated),{code:'config_confirmation_invalid'});
  const offline=await propose(a.id,'first');
  await broker.dispatch('peer.state',{actor:actor(a.id),state:'offline'});
  store.register({...first,contextStart:true});
  await assert.rejects(confirm(a.id,offline),{code:'config_confirmation_invalid'});
  await confirm(b.id,other);assert.equal(loadBridgeConfig(home).implicit,'never');
});

test('协调器启动期间的配置改动在首轮热重载生效',async t=>{
  const home=temporary(t),reload=new ConfigurationReload(home),initial=loadBridgeConfig(home);
  writeFileSync(path.join(home,'config.toml'),'[collaboration]\nimplicit="never"\n','utf8');
  const store=new Store(':memory:'),broker=new Broker(store,initial,{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home,undefined,undefined,undefined,reload);
  t.after(async()=>{await broker.stop();store.close();});
  assert.equal(broker.config.implicit,'on-demand');
  await broker.pump();
  assert.equal(broker.config.implicit,'never');
  assert.equal(store.events().filter(event=>event.type==='configuration.reload.applied').length,1);
});

test('给人看的配置命令附可读文字，只有人工待确认页显示本次提议的完整启动命令',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-07T08:00:00.982Z')});
  const home=temporary(t),service=new InHostConfiguration(home),who=session('claude');
  const list=service.human(who,['list']) as any;
  assert.match(list.text,/^nxbridge 配置（/);assert.match(list.text,/\n- collaboration\.implicit = \S+（默认值/);assert.ok(Array.isArray(list.entries),'结构化字段保留');
  assert.match((service.human(who,['set','collaboration.implicit','never']) as any).text,/^已修改：collaboration\.implicit。保存成功/);
  assert.equal((service.human(who,['set','collaboration.implicit','never']) as any).text,'配置没有变化。');
  const shown=service.model(who,{action:'set',key:'hosts.codex.command',value:['程序','--token','仅供本人核对']}) as any;
  assert.equal(shown.text,undefined,'模型拿到的结果不附文字');
  assert.doesNotMatch(JSON.stringify(shown),/仅供本人核对/);
  const pending=service.human(who,['pending']) as any;
  assert.match(pending.text,/^待确认的配置变更（还剩 10 分钟有效）：\n- hosts\.codex\.command：（未设置） → /);
  assert.match(pending.text,/核对无误后，在本窗口输入下面这一行确认：\n\/nxbridge config confirm [a-f0-9]{16}$/);
  assert.match(pending.text,/\["程序","--token","仅供本人核对"\]/);
  assert.equal(pending.expiresAt,shown.expiresAt);
  t.mock.timers.tick(9000);assert.match((service.human(who,['pending']) as any).text,/还剩 9 分钟有效/);
  t.mock.timers.tick(9*60000);assert.match((service.human(who,['pending']) as any).text,/1 分钟内过期/);
});

test('三家宿主的启动参数和环境变量只能由本人确认，提案快照和审计不泄漏环境值',t=>{
  const home=temporary(t),audit:unknown[]=[],service=new InHostConfiguration(home,Date.now,()=>{},(name,data)=>audit.push({name,data}));
  for(const host of ['claude','codex','agy'] as const){
    const who={...session('codex'),host},key='hosts.'+host+'.env',argsKey='hosts.'+host+'.args';
    const envField=`${host}Env` as const,argsField=`${host}Args` as const;
    const before={PUBLIC:'原始秘密'},env={LABEL:'新秘密\n\u202e',EMPTY:''},args=host==='codex'?['--token=参数秘密']:['--token','参数秘密'];
    const expected=[...args];
    writeConfiguration(home,[{key,value:before}],'terminal');
    const proposal=makeProposal(service,who,{action:'propose',edits:[{key,value:env},{key:argsKey,value:args}]});
    assert.equal(proposal.status,'needs_confirmation');
    assert.deepEqual(loadBridgeConfig(home)[envField],before);
    assert.doesNotMatch(JSON.stringify(proposal),/秘密/);
    env.LABEL='提交后替换';args[args.length-1]='提交后替换';
    const pending=service.human(who,['pending']) as any;
    assert.match(pending.text,/新秘密\\n\\u202e/);assert.match(pending.text,/参数秘密/);
    assert.doesNotMatch(pending.text,/原始秘密|提交后替换/);
    service.human(who,['confirm',proposal.token]);
    const saved=loadBridgeConfig(home);
    assert.deepEqual(saved[envField],{LABEL:'新秘密\n\u202e',EMPTY:''});
    assert.deepEqual(saved[argsField],expected);
    const list=service.model(who,{action:'list'}) as any;
    assert.equal(list.lastChange.origin,host+'-user');
    assert.doesNotMatch(JSON.stringify([audit,list,service.model(who,{action:'get',key})]),/秘密|提交后替换/);
    const unset=makeProposal(service,who,{action:'unset',key});assert.doesNotMatch(JSON.stringify(unset),/秘密/);
    assert.doesNotMatch(JSON.stringify(service.pending(who)),/秘密/);
    service.confirm(who,unset.token);
  }
});

test('模型不能通过单项或批量配置提议加载器变量，用户可在原生命令中亲自设置',t=>{
  const home=temporary(t),who=session('claude'),service=new InHostConfiguration(home),key='hosts.claude.env';
  for(const name of ['LD_PRELOAD','Dyld_Insert_Libraries','node_options','NODE_PATH','PATH','PYTHONPATH','BASH_ENV']){
    const change={key,value:{[name]:'拒绝值'}};
    for(const input of [{action:'set',...change},{action:'propose',edits:[{key:'questions.timeout_ms',value:45},change]}])
      assert.throws(()=>service.model(who,input),error=>{
        assert.doesNotMatch(String(error),/拒绝值/);return (error as any).code==='config_manual_required';
      });
  }
  assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  assert.throws(()=>service.pending(who),{code:'config_proposal_missing'});
  service.human(who,configurationArguments('set hosts.claude.env {"NODE_OPTIONS":"手写设置", "LABEL":"含 空格"}'));
  assert.deepEqual(loadBridgeConfig(home).claudeEnv,{NODE_OPTIONS:'手写设置',LABEL:'含 空格'});
  assert.doesNotMatch(JSON.stringify(service.model(who,{action:'get',key})),/手写设置|含 空格/);
});

test('环境提案按最后生效的整表比较，保留 PATH 可提议其他变量，修改或省略加载器变量均拒绝',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('codex');
  for(const host of ['claude','codex','agy'] as const){
    const key='hosts.'+host+'.env',initial={PATH:'私密路径',LABEL:'原始值'},next={...initial,LABEL:'新值'};
    writeConfiguration(home,[{key,value:initial}],'terminal');
    for(const input of [
      {action:'unset',key},{action:'set',key,value:{LABEL:'新值'}},
      {action:'set',key,value:{...next,PATH:'其他私密路径'}},
      {action:'propose',edits:[{key,value:next},{key}]},
      {action:'propose',edits:[{key,value:{Path:'私密路径'}}]},
    ])assert.throws(()=>service.model(who,input),error=>{
      assert.equal((error as any).code,'config_manual_required');assert.ok(String(error).includes(key));
      assert.match(String(error),/PATH/);assert.doesNotMatch(String(error),/私密路径|新值/);return true;
    });
    const proposal=makeProposal(service,who,{action:'propose',edits:[{key},{key,value:next}]});
    assert.equal(proposal.status,'needs_confirmation');assert.doesNotMatch(JSON.stringify(proposal),/私密路径|新值|原始值/);
    assert.deepEqual(loadBridgeConfig(home)[`${host}Env` as const],initial);
    const pending=service.human(who,['pending']) as any;
    assert.match(pending.text,/私密路径/);assert.match(pending.text,/新值/);
    service.confirm(who,proposal.token);
    assert.deepEqual(loadBridgeConfig(home)[`${host}Env` as const],next);
  }
});

test('Claude 内联设置同样比较加载器变量，保留旧值修改其他项须经人工确认',t=>{
  const home=temporary(t),service=new InHostConfiguration(home),who=session('codex'),key='hosts.claude.args';
  const settings=(env:Record<string,string>)=>JSON.stringify({env});
  const base={PATH:'私密路径',LABEL:'旧值'},next={...base,LABEL:'新值'};
  const manual=(error:unknown)=>{
    assert.equal((error as any).code,'config_manual_required');
    assert.match(modelError(error).message,/--settings\.env.*(?:PATH|NODE_OPTIONS)|(?:PATH|NODE_OPTIONS).*--settings\.env/);
    assert.doesNotMatch(String(error)+modelError(error).message,/私密路径|机密|新值/);return true;
  };
  assert.throws(()=>service.model(who,{action:'set',key,value:['--settings='+settings({NODE_OPTIONS:'机密'})]}),manual);
  const original=['--settings',settings(base)];
  writeConfiguration(home,[{key,value:original}],'terminal');
  for(const value of [undefined,['--settings','{}'],['--settings='+settings({PATH:'机密'})],['--settings='+settings({NODE_OPTIONS:'机密'}),...original]])
    assert.throws(()=>service.model(who,{action:'propose',edits:[{key,value}]}),manual);
  const args=['--settings='+settings(next)];
  const proposal=makeProposal(service,who,{action:'set',key,value:args});
  assert.doesNotMatch(JSON.stringify(proposal),/私密路径|新值/);
  assert.deepEqual(loadBridgeConfig(home).claudeArgs,original);
  service.confirm(who,proposal.token);assert.deepEqual(loadBridgeConfig(home).claudeArgs,args);
});
