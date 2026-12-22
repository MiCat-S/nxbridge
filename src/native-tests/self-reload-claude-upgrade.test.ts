import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify,stripVTControlCharacters} from 'node:util';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {verifyPublish} from '../install/runtime-install.js';
import type {ModReloadRecord} from '../integration/mod/mod-reload-ledger.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {brokerCall} from '../ipc/ipc.js';
import {resolveCli} from '../process/host-command.js';
import {processIdentity} from '../process/process.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import type {Endpoint,Message,Pair,Peer} from '../types.js';
import {readModelBody} from './model-http-fixture.js';
import {publishEnvironment} from './publish-fixture.js';
import {NativeTerminal} from './terminal-fixture.js';

const previous=process.env.NXBRIDGE_TEST_REL10_PUBLISH,execute=promisify(execFile);

const revisions=new Map([['0.1.2-0f6f1086aa9a','a789fee1497c1a4a'],['0.1.2-4549934090a5','3e3665cb5ff3586e']]);
const entry='plugins/claude/hooks/register.js',incoming='REL10_AFTER_UPDATE_INBOX';
interface Status {
  peers:Peer[];endpoints:Endpoint[];messages:Message[];
  pairs:(Pair&{problems:StatusProblem[]})[];
  capabilities:{integrationIssues:{peerId?:string;code:string;quiet?:boolean}[]};
}

test('Windows 第十版 Claude 窗口在 update --from 后自动重载，原会话无需操作即可收信',
  {skip:process.platform!=='win32'||!previous,timeout:170000},async t=>{
  const prior=path.resolve(previous!),candidate=path.resolve(process.env.NXBRIDGE_TEST_CANDIDATE_PUBLISH??path.join(PACKAGE_ROOT,'publish'));
  const from=verifyPublish(prior),to=verifyPublish(candidate),oldRevision=revisions.get(from.buildId);
  assert.ok(oldRevision&&readFileSync(path.join(prior,entry)).includes(oldRevision),'须提供真实第十版发布目录');
  const published=readFileSync(path.join(candidate,entry));
  assert.ok(from.buildId!==to.buildId&&!published.includes(oldRevision),'候选发布包必须包含新版插件');

  const claude=resolveCli('claude'),codex=resolveCli('codex');
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),bin=path.join(root,'fixture-bin');
  const claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex'),profile=path.join(root,'fixture-profile');
  for(const directory of [home,bin,claudeHome,codexHome,profile])mkdirSync(directory);
  const requests:string[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){
        res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1}');return;
      }
      const body=JSON.parse(raw.toString('utf8')),messages=JSON.stringify(body.messages??[]);
      const main=body.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      if(main)requests.push(messages);
      const text=main?(messages.includes(incoming)?'REL10_DELIVERED':'REL10_READY'):'{"state":"done"}';
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:body.model,content:[],
        stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
      if(!body.stream){
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({...message,content:[{type:'text',text}],stop_reason:'end_turn'}));return;
      }
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [
        {type:'message_start',message},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text}},{type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},{type:'message_stop'},
      ])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){errors.push(String(error));if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const local={ANTHROPIC_API_KEY:'rel10-upgrade-local-only',ANTHROPIC_BASE_URL:'http://127.0.0.1:'+(model.address() as AddressInfo).port,
    DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',ENABLE_TOOL_SEARCH:'true'};
  const restore=overrideEnvironment({...local,HOME:profile,USERPROFILE:profile,NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome});
  const rpc={home,start:false},status=()=>brokerCall<Status>('status',{},rpc);
  let terminal:NativeTerminal|undefined,db:DatabaseSync|undefined,record:ModReloadRecord|undefined,passed=false;
  t.after(async()=>{
    try{
      if(!passed)t.diagnostic(JSON.stringify({errors,requests:requests.length,record,output:stripVTControlCharacters(terminal?.output??'').slice(-2500),
        status:await status().catch(()=>undefined)}));
      db?.close();await terminal?.close();
    }finally{
      model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));
      try{await brokerCall('shutdown',{releaseOwned:false},rpc).catch(()=>{});await temp.cleanup();}finally{restore();}
    }
  });
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,implicit:'never',compatibilityWake:'strict',claudeHome,codexHome,
    claudeBinary:claude.prefix[0]??claude.command,codexBinary:codex.prefix[0]??codex.command}),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(dir=>[dir.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,projects,
    customApiKeyResponses:{approved:[local.ANTHROPIC_API_KEY.slice(-20)],rejected:[]}}),'utf8');
  writeFileSync(path.join(claudeHome,'settings.json'),JSON.stringify({crossSessionInbound:'accept',env:local}),'utf8');
  const env=publishEnvironment(home,bin);

  for(const key of Object.keys(env))if(/^(ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|NO_PROXY)$/i.test(key))delete env[key];
  env.NO_PROXY='127.0.0.1,localhost';
  const run=async(source:string,...args:string[])=>JSON.parse((await execute(process.execPath,
    ['--no-warnings',path.join(source,'nxbridge.mjs'),...args,'--bin-dir',bin],
    {cwd:root,env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024})).stdout);
  assert.equal((await run(prior,'setup')).runtime.buildId,from.buildId);

  terminal=await NativeTerminal.start(root,home,claude.command,[...claude.prefix,'--model','claude-sonnet-4-6'],root,
    {...env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  const {pid,startedAt}=terminal.identity;
  const endpoint=(view:Status)=>view.endpoints.find(ep=>ep.active&&ep.pid===pid&&ep.procStart===startedAt);
  await terminal.wait(async()=>{
    if(!stripVTControlCharacters(terminal!.output).replace(/\s+/gu,'').includes('forshortcuts'))return false;
    const view=await status().catch(()=>undefined),ep=view&&endpoint(view);
    return !!ep&&ep.modRevision===oldRevision&&!!ep.nativeDecision;
  },'第十版 Claude 未完成启动登记',35000);
  await terminal.prompt('初始化旧版插件');
  await terminal.wait(async()=>{
    if(!terminal!.output.includes('REL10_READY'))return false;
    const health=endpoint(await status())?.nativeHealth;
    return health?.state==='ready'&&health.completion==='completed';
  },'旧插件未完成原生预热轮次');
  const before=await status(),member=before.peers.find(peer=>peer.id===endpoint(before)?.peerId);
  assert.ok(member?.sessionId&&member.owner==='user'&&requests.length);
  const source=await processIdentity(process.pid),sessionId='rel10-counterpart';
  const partner=await brokerCall<Peer>('register',{host:'codex',sessionId,cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:sessionId,pid:source.pid,procStart:source.startedAt}},rpc);
  const pair=await brokerCall<Pair>('pair',{claude:member.id,codex:partner.id},rpc);
  const old=await brokerCall('ping',{},rpc);
  assert.equal(old.runtime.buildId,from.buildId);
  const turns=requests.length,offset=terminal.output.length;
  const update=await run(candidate,'update','--from',candidate);
  assert.equal(update.installed,true);assert.equal(update.runtime.buildId,to.buildId);
  assert.equal(update.brokerRestarted,true,JSON.stringify(update.brokerUpdateFailure??update.notes));
  const current=await brokerCall('ping',{},rpc);
  assert.equal(current.runtime.buildId,to.buildId);

  db=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true});
  const lookup=db.prepare('SELECT value FROM settings WHERE key=?');
  let newRevision:string|undefined;
  const check=async()=>{
    const view=await status(),active=view.pairs.find(p=>p.id===pair.id&&!p.archived);
    assert.ok(active&&active.claude===member.id&&active.codex===partner.id,'原配对已改变');
    assert.equal(view.peers.find(p=>p.id===member.id)?.sessionId,member.sessionId);
    assert.deepEqual(active.problems.filter(p=>p.member_id===member.id&&p.owner==='user'),[],'自动重载要求用户操作');
    const issues=view.capabilities.integrationIssues.filter(row=>row.peerId===member.id&&
      ['mod_stale','mod_missing','claude_mod_reload_pending','claude_mod_restart'].includes(row.code));
    assert.deepEqual(issues.filter(row=>!row.quiet),[],'重载期间不应提示用户');
    const row=lookup.get('modReload:'+member.id);
    record=row&&JSON.parse(String(row.value));
    const phase=record?.progress,ep=endpoint(view);

    const released=!record?.command&&(phase?.kind!=='reserved'||phase.invoked===true&&!!phase.source);
    const ready=released&&!issues.length&&ep?.peerId===member.id&&!!ep.modRevision&&published.includes(ep.modRevision);
    if(ready)newRevision=ep.modRevision;
    return {view,ready};
  };
  await terminal.wait(async()=>{
    await delay(450);
    return (await check()).ready&&/Reloaded:|重新加载了/.test(stripVTControlCharacters(terminal!.output.slice(offset)));
  },'原窗口未在空闲时自动重载并归还旧命令',65000);
  assert.equal(requests.length,turns,'升级不能额外唤醒模型');

  const sent=await brokerCall<{message_id:string}>('send',{actor:{host:'codex',sessionId,memberId:partner.id,callId:'after-update'},
    message:incoming},{...rpc,timeout:15000});
  await terminal.wait(async()=>{
    const {view,ready}=await check(),message=view.messages.find(m=>m.id===sent.message_id);
    if(!ready||message?.state!=='contextObserved'||!requests.some(body=>body.includes(incoming)&&body.includes(sent.message_id)))return false;
    assert.equal(message.attempts,1);
    return terminal!.output.slice(offset).includes('REL10_DELIVERED');
  },'新版插件未在原会话接收搭档消息');
  assert.deepEqual(errors,[]);passed=true;
  t.diagnostic(JSON.stringify({from:from.buildId,to:to.buildId,oldBroker:old.pid,newBroker:current.pid,window:pid,
    oldRevision,newRevision,session:member.sessionId,pair:pair.id,
    message:sent.message_id,automaticReload:true,realModelCalls:0}));
});
