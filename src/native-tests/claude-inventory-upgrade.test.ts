import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {promisify} from 'node:util';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {verifyPublish} from '../install/runtime-install.js';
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

const previous=process.env.NXBRIDGE_TEST_REL10_PUBLISH,execute=promisify(execFile);
const incoming='REL10_INITIAL_BACKGROUND_MESSAGE';
interface Status {peers:Peer[];endpoints:Endpoint[];messages:Message[];pairs:Pair[]}

test('第十版后台把空闲输入框误判为等待审批，升级后自动投递原消息一次',
  {skip:process.platform!=='win32'||!previous,timeout:170000},async t=>{
  const prior=path.resolve(previous!),candidate=path.resolve(process.env.NXBRIDGE_TEST_CANDIDATE_PUBLISH??path.join(PACKAGE_ROOT,'publish'));
  const from=verifyPublish(prior),to=verifyPublish(candidate);
  assert.equal(from.buildId,'0.1.2-0f6f1086aa9a');assert.notEqual(from.buildId,to.buildId);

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
  t.after(async()=>{
    model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));
    try{await brokerCall('shutdown',{releaseOwned:false},rpc).catch(()=>{});await temp.cleanup();}finally{restore();}
  });
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,compatibilityWake:'strict',claudeHome,codexHome,
    claudeBinary:claude.prefix[0]??claude.command,codexBinary:codex.prefix[0]??codex.command}),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(dir=>[dir.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,projects,
    customApiKeyResponses:{approved:[local.ANTHROPIC_API_KEY.slice(-20)],rejected:[]}}),'utf8');
  const settings=path.join(claudeHome,'settings.json');
  writeFileSync(settings,JSON.stringify({skipDangerousModePermissionPrompt:true,crossSessionInbound:'accept',
    permissions:{defaultMode:'default'},env:local}),'utf8');
  const env=publishEnvironment(home,bin);

  for(const key of Object.keys(env))if(/^(ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|NO_PROXY)$/i.test(key))delete env[key];
  env.NO_PROXY='127.0.0.1,localhost';
  const run=async(source:string,...args:string[])=>JSON.parse((await execute(process.execPath,
    ['--no-warnings',path.join(source,'nxbridge.mjs'),...args,'--bin-dir',bin],
    {cwd:root,env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024})).stdout);
  assert.equal((await run(prior,'setup')).runtime.buildId,from.buildId);
  const initialSettings=readFileSync(settings,'utf8');
  await execute(process.execPath,[path.join(prior,'nxbridge.mjs'),'status'],{cwd:root,env,windowsHide:true,timeout:15000});
  assert.equal((await brokerCall('ping',{},rpc)).runtime.buildId,from.buildId);
  const source=await processIdentity(process.pid),sessionId='rel10-inventory-start';
  const sender=await brokerCall<Peer>('register',{host:'codex',sessionId,cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:sessionId,pid:source.pid,procStart:source.startedAt}},rpc);
  const first=await brokerCall<{message_id:string}>('send',{actor:{host:'codex',sessionId,memberId:sender.id,callId:'initial'},
    message:incoming},{...rpc,timeout:35000});
  const snapshot=async()=>{
    const view=await status(),pair=view.pairs.find(row=>!row.archived&&row.codex===sender.id);
    const peer=view.peers.find(row=>row.id===pair?.claude),ep=view.endpoints.find(row=>row.active&&row.peerId===peer?.id);
    const message=view.messages.find(row=>row.id===first.message_id);
    return{pair,peer,ep,message};
  };
  const deadline=Date.now()+25000;
  let before=await snapshot();
  while(!before.ep?.modRevision||before.peer?.state!=='needsHuman'){
    assert.ok(Date.now()<deadline&&requests.length===0,'第十版没有复现首条消息等待');await delay(250);before=await snapshot();
  }
  assert.equal(before.peer.owner,'nxbridge');assert.ok(before.peer.sessionId&&before.ep.pid&&before.ep.procStart);
  assert.equal(before.ep.modRevision,'a789fee1497c1a4a');
  const inventory=JSON.parse((await execute(claude.command,[...claude.prefix,'agents','--json','--all'],{cwd:root,env,windowsHide:true,timeout:8000})).stdout);
  const observed=inventory.find((row:{pid:number})=>row.pid===before.ep!.pid);
  assert.equal(observed.sessionId,before.peer.sessionId);assert.equal(observed.state,'blocked');assert.equal(observed.status,'idle');
  assert.equal(before.message?.state,'accepted');assert.equal(requests.length,0);
  t.diagnostic('已复现原生空闲、任务阻塞和首条消息未投递');
  const update=await run(candidate,'update','--from',candidate);
  assert.equal(update.installed,true);assert.equal(update.brokerRestarted,true);
  assert.equal((await brokerCall('ping',{},rpc)).runtime.buildId,to.buildId);
  const end=Date.now()+40000;
  for(;;){
    const {pair,peer,ep,message}=await snapshot();
    assert.equal(pair?.id,before.pair?.id);assert.equal(peer?.id,before.peer.id);
    assert.equal(peer?.sessionId,before.peer.sessionId);
    if(ep){
      assert.equal(ep.pid,before.ep.pid);assert.equal(ep.procStart,before.ep.procStart);
    }
    if(message?.state==='contextObserved'&&ep?.nativeHealth?.state==='ready'&&peer?.state==='ready'){
      assert.equal(message.attempts,1);break;
    }
    assert.ok(Date.now()<end,JSON.stringify({state:peer?.state,delivery:message?.state,requests:requests.length,errors}));
    await delay(300);
  }
  assert.equal(requests.filter(row=>row.includes(incoming)&&row.includes(first.message_id)).length,1);
  assert.deepEqual(errors,[]);assert.equal(readFileSync(settings,'utf8'),initialSettings);
  t.diagnostic(JSON.stringify({from:from.buildId,to:to.buildId,sameProcess:true,sameSession:true,deliveries:1,realModelCalls:0}));
});
