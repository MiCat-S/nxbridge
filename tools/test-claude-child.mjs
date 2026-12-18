
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,readdirSync,existsSync,lstatSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
const rootPrecondition=process.argv[4]==='--root-precondition';
const rootLaunch=process.argv[4]==='--root-launch';
if(rootLaunch)delete process.env.IS_SANDBOX;
const profileOnly=rootPrecondition||rootLaunch||process.argv[4]==='--profile-only';
const stopProofOnly=process.argv[4]==='--stop-proof';
const migrationProof=process.argv[4]==='--migration-proof',upgradeAdopt=process.argv[4]==='--upgrade-adopt',legacyRelease=migrationProof||upgradeAdopt,legacyPublish=process.argv[5];
if(legacyRelease)assert.ok(process.argv[3]&&legacyPublish,'迁移验收需要新旧两个发布入口');
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),base=path.join(root,'dist/');
const {resolveCli}=await import(base+'process/host-command.js');
const {windowRequest}=await import(base+'tests/support/takeover-controller.js');
const claude=resolveCli('claude'),codex=resolveCli('codex'),node=process.execPath;
const ownRegistry=process.env.NXBRIDGE_PROCESS_REGISTRY?undefined:mkdtempSync(path.join(tmpdir(),'nxbridge-test-processes-'));
process.env.NXBRIDGE_PROCESS_REGISTRY??=ownRegistry;process.env.NXBRIDGE_TEST_SCOPE??=randomUUID();
const fixture={directory:process.argv[2]},directory=mkdtempSync(fixture.directory+'/child-lifecycle-'),home=directory+'/home',bridge=home+'/.nxbridge',claudehome=home+'/.claude';
for(const dir of ['','.claude','.codex','.local/bin','.run'])mkdirSync(home+'/'+dir,{recursive:true,mode:0o700});

const env={NXBRIDGE_PROCESS_REGISTRY:process.env.NXBRIDGE_PROCESS_REGISTRY,NXBRIDGE_TEST_SCOPE:process.env.NXBRIDGE_TEST_SCOPE,HOME:home,PATH:[home+'/.local/bin',path.dirname(node),'/usr/local/bin','/usr/bin','/bin'].join(path.delimiter),LANG:'C.UTF-8',NXBRIDGE_HOME:bridge,CLAUDE_CONFIG_DIR:claudehome,CODEX_HOME:home+'/.codex',XDG_RUNTIME_DIR:home+'/.run',DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},requests=[],errors=[];let phase=1,hold=false,release,toolMode='reply';

if(process.env.WSL_DISTRO_NAME)env.WSL_DISTRO_NAME=process.env.WSL_DISTRO_NAME;
if(rootPrecondition)env.IS_SANDBOX='0';
Object.assign(process.env,env);
if(legacyRelease){env.ENABLE_TOOL_SEARCH='false';process.env.ENABLE_TOOL_SEARCH='false';}
let scheduledId;
function toolInput(tool,body){
 if(tool==='SendMessage')return{to:'nxbridge:codex',message:'托管回复 '+phase};
 if(tool==='Bash')return{command:'printf approval > '+directory+'/must-not-exist',description:'隔离审批验收'};
 if(tool==='CronCreate'||tool==='CronDelete'){
  assert.ok(body.tools.some(entry=>entry.name===tool),'原生托管 Claude 未暴露 '+tool+'；请求工具：'+body.tools.map(entry=>entry.name).join(', '));
  return tool==='CronCreate'?{cron:'0 0 1 * *',prompt:'隔离验收不会触发的任务',recurring:false,durable:false}:{id:scheduledId};
 }
 return{questions:[{header:'接管验证',question:'选择一个验收项',options:[{label:'甲',description:'第一项'},{label:'乙',description:'第二项'}],multiSelect:false}]};
}
const model=http.createServer(async(req,res)=>{try{
 let raw='';for await(const c of req)raw+=c;if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;}
 const body=JSON.parse(raw);requests.push(body);
 const main=body.tools?.some(t=>t.name==='ListAgents'),results=(body.messages??[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(v=>v.type==='tool_result'),id='child-'+toolMode+'-'+phase;
 const result=results.find(r=>r.tool_use_id===id),tool=main&&!result?(toolMode==='reply'?'SendMessage':toolMode):undefined,input=toolInput(tool,body);
 if(toolMode==='CronCreate'&&result){
  scheduledId=/Scheduled (?:recurring job|one-shot task) ([\w-]+)/.exec(JSON.stringify(result.content))?.[1];
  assert.ok(scheduledId,'无法从原生 CronCreate 回执核验任务 ID：'+JSON.stringify(result.content));
 }
 if(hold&&main)await new Promise(r=>release=r);
 res.writeHead(200,{'content-type':'text/event-stream'});
 for(const e of [{type:'message_start',message:{id:'owned-'+requests.length,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}},{type:'content_block_start',index:0,content_block:tool?{type:'tool_use',id,name:tool,input:{}}:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:tool?{type:'input_json_delta',partial_json:JSON.stringify(input)}:{type:'text_delta',text:'done'}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:1}},{type:'message_stop'}])res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');res.end();
}catch(e){errors.push(String(e));res.end();}});await new Promise(r=>model.listen(0,'127.0.0.1',r));

const key='child-lifecycle-fake',url='http://127.0.0.1:'+model.address().port;env.ANTHROPIC_API_KEY=key;env.ANTHROPIC_BASE_URL=url;Object.assign(process.env,env);writeFileSync(claudehome+'/settings.json',JSON.stringify({crossSessionInbound:'accept',...(profileOnly||legacyRelease?{skipDangerousModePermissionPrompt:true}:{}),env:{ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:url,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}));writeFileSync(claudehome+'/.claude.json',JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:[key.slice(-20)],rejected:[]},projects:{[directory]:{hasTrustDialogAccepted:true}}}));
const {preparePlugins}=await import(base+'install/setup.js'),{brokerCall}=await import(base+'ipc/ipc.js'),{processIdentity,liveProcess}=await import(base+'process/process.js'),{saveClaudeBackground}=await import(base+'hosts/claude/claude-capability.js'),{childCall,claudeChild}=await import(base+'hosts/claude/claude-child.js');
const {persistentSocketDirectory}=await import(base+'process/posix/persistent-socket-directory.js');
const {managedRecoveryKey}=await import(base+'broker/recovery/managed-recovery.js'),{Store}=await import(base+'storage/store.js');
function inboxPath(record){
 const address=record.registration.endpoint.address,name=path.basename(address);
 assert.match(name,/^ci-[a-f0-9]{16}\.sock$/);
 assert.equal(path.dirname(address),persistentSocketDirectory(bridge,name));
 assert.ok(lstatSync(address).isSocket());return address;
}
const {registerTestDirectory,cleanupTestProcesses}=await import(base+'process/test-processes.js'),{stopOwnedProcess}=await import(base+'process/process-stop.js');registerTestDirectory(directory);

const marketplace=process.argv[3]?path.join(bridge,'marketplace'):await preparePlugins(bridge);
const plugin=path.join(marketplace,'plugins','claude'),wrapper=directory+'/wrapper.mjs',nativeErrors=directory+'/native-stderr.log',nativeOutput=directory+'/native-stdout.log',nativeDebug=directory+'/native-debug.log';writeFileSync(wrapper,`import{spawn}from'node:child_process';import{appendFileSync}from'node:fs';const args=process.argv.slice(2);if(args[0]==='agents'||args.includes('--bg'))process.exit(2);const launch=args[0]==='plugin'||args.includes('--version')?args:[...args,'--plugin-dir',${JSON.stringify(plugin)},'--debug-file',${JSON.stringify(nativeDebug)}];const c=spawn(${JSON.stringify(claude.command)},[...${JSON.stringify(claude.prefix)},...launch],{stdio:args.includes('-p')?['inherit','pipe','pipe']:'inherit',env:process.env});c.stdout?.on('data',data=>{appendFileSync(${JSON.stringify(nativeOutput)},data);process.stdout.write(data);});c.stderr?.on('data',data=>appendFileSync(${JSON.stringify(nativeErrors)},data));for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>c.kill(s));c.once('exit',(code)=>process.exit(code??1));`);
const stopProofFile=directory+'/native-stop-proof.json',legacyCliMarker=directory+'/legacy-claude-cli';let legacyPaths;
const proofWriter='const fs=require("node:fs"),file=process.argv[1],pending=file+"."+process.pid+".tmp";fs.writeFileSync(pending,process.argv[2],"utf8");fs.renameSync(pending,file);';
if(stopProofOnly||legacyRelease){
 const proofPlugin=directory+'/stop-proof',mcpConfig=directory+(legacyRelease?'/.mcp.json':'/stop-proof-mcp.json');
 mkdirSync(proofPlugin+'/.claude-plugin',{recursive:true});mkdirSync(proofPlugin+'/hooks');
 writeFileSync(proofPlugin+'/.claude-plugin/plugin.json',JSON.stringify({name:'stop-proof',version:'1.0.0'}));
 writeFileSync(proofPlugin+'/hooks/hooks.json',JSON.stringify({modules:['./proof.js']}));

 writeFileSync(proofPlugin+'/hooks/proof.js',`export function register(on){
  on('classic.Stop',async($,e,next)=>{
   if(!e.agent_id&&!e.agent_transcript_path){
    const count=value=>Array.isArray(value)?value.length:null;
    const evidence={sessionId:e.session_id,tasks:count(e.background_tasks),crons:count(e.session_crons)};
    await $.process.run([${JSON.stringify(node)},'-e',${JSON.stringify(proofWriter)},${JSON.stringify(stopProofFile)},JSON.stringify(evidence)]);
   }
   return next(e);
  });
 }`);

 const neutralMcp=directory+'/stop-proof-mcp.mjs';
 if(legacyRelease)writeFileSync(neutralMcp,"import{createInterface}from'node:readline';const out=m=>process.stdout.write(JSON.stringify(m)+'\\n');createInterface({input:process.stdin}).on('line',line=>{let m;try{m=JSON.parse(line);}catch{return;}if(m.id===undefined)return;if(m.method==='initialize')out({jsonrpc:'2.0',id:m.id,result:{protocolVersion:m.params?.protocolVersion??'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'stop-proof',version:'1.0.0'}}});else if(m.method==='tools/list')out({jsonrpc:'2.0',id:m.id,result:{tools:[]}});else out({jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'method not found'}});});\n");
 writeFileSync(mcpConfig,JSON.stringify({mcpServers:{'stop-proof':{command:node,args:legacyRelease?[neutralMcp]:[base+'mcp-entry.js','mcp','--host','claude']}}}));
 let source=readFileSync(wrapper,'utf8').replace("'--debug-file',","'--plugin-dir',"+JSON.stringify(proofPlugin)+",'--mcp-config',"+JSON.stringify(mcpConfig)+",'--debug-file',");

 if(migrationProof){

  writeFileSync(legacyCliMarker,'');
  source=source.replace("import{appendFileSync}from'node:fs';","import{appendFileSync,existsSync}from'node:fs';").replace("const args=process.argv.slice(2);","const args=process.argv.slice(2);if(args.includes('--nxbridge-capability-probe')&&args.includes('--messaging-socket-path')&&existsSync("+JSON.stringify(legacyCliMarker)+")){process.stderr.write(\"error: unknown option '--messaging-socket-path'\\n\");process.exit(1);}");
 }
 writeFileSync(wrapper,source);
}
if(profileOnly){
 const proofPlugin=directory+'/profile-proof';mkdirSync(proofPlugin+'/.claude-plugin',{recursive:true});mkdirSync(proofPlugin+'/hooks');
 writeFileSync(proofPlugin+'/.claude-plugin/plugin.json',JSON.stringify({name:'profile-proof',version:'1.0.0'}));writeFileSync(proofPlugin+'/hooks/hooks.json',JSON.stringify({modules:['./proof.js']}));

 writeFileSync(proofPlugin+'/hooks/proof.js',`export function register(on){
 on('session.append',async($,e,next)=>{const result=await next(e);if(e.door==='command'&&JSON.stringify(result.message).includes('<local-command-stdout>'))try{
  const evidence={result,user:await $.settings.read({source:'user'}),merged:await $.settings.read({key:'effortLevel'})};
  await $.process.run([${JSON.stringify(node)},'-e',${JSON.stringify(proofWriter)},${JSON.stringify(directory+'/effort-command-proof.json')},JSON.stringify(evidence)]);
 }catch(error){await $.ui.status('NXBRIDGE_PROFILE_READ_PROOF_ERROR '+String(error));}return result;});}
 `);
 const source=readFileSync(wrapper,'utf8').replace("args[0]==='agents'","args.includes('agents')").replace("args[0]==='plugin'","args.includes('plugin')").replace("const args=process.argv.slice(2);","const args=process.argv.slice(2);if(!args.includes('--version')&&!args.includes('plugin')&&!args.includes('agents')){const i=args.indexOf('--settings');if(args.filter(v=>v==='--settings').length!==1||JSON.parse(args[i+1]??'{}').env?.NXBRIDGE_PROFILE_SENTINEL!=='preserved')process.exit(71);}").replace("'--debug-file',","'--plugin-dir',"+JSON.stringify(proofPlugin)+",'--debug-file',");writeFileSync(wrapper,source);
}
const {writeConfiguration}=await import(base+'config/configuration.js'),{loadConfig}=await import(base+'config/load.js');writeConfiguration(bridge,[{key:'hosts.claude.command',value:[node,wrapper,...(profileOnly?['--settings',JSON.stringify({env:{NXBRIDGE_PROFILE_SENTINEL:'preserved'}})]:[])]},{key:'hosts.claude.home',value:claudehome},{key:'hosts.codex.home',value:home+'/.codex'},{key:'hosts.codex.binary',value:codex.prefix[0]??codex.command},...(profileOnly?[{key:'partners.claude.model',value:'sonnet'},{key:'partners.claude.effort',value:'low'}]:[]),...(migrationProof?[{key:'partners.claude.effort',value:'medium'}]:[])],'setup');const config=loadConfig(bridge);saveClaudeBackground(bridge,config,{available:false,checkedAt:Date.now()});
const actor={host:'codex',sessionId:'owned-sender',callId:'phase-1'},report={directory,paidCalls:0,steps:[]};let foreground,foregroundTty=false,peerId,sessionId,foregroundOutput='',foregroundErrors='';
const status=()=>brokerCall('status');const wait=async f=>{const end=Date.now()+40000;while(!await f()){if(Date.now()>end){const snapshot=await status();throw Error('托管生命周期等待超时 '+JSON.stringify({phase,toolMode,errors,count:requests.length,peers:snapshot.peers.map(p=>({id:p.id,state:p.state,owner:p.owner,sessionId:p.sessionId})),endpoints:snapshot.endpoints.map(e=>({pid:e.pid,active:e.active,questionSupport:e.questionSupport})),record:peerId?claudeChild(bridge,peerId):undefined,sends:report.sends?.slice(-2),foregroundOutput:foregroundOutput.slice(-2000),foregroundErrors:foregroundErrors.slice(-1000),log:existsSync(bridge+'/run/claude-child.log')?readFileSync(bridge+'/run/claude-child.log','utf8').slice(-1000):''}));}await new Promise(r=>setTimeout(r,100));}};
async function send(){actor.callId='phase-'+phase;const result=await brokerCall('send',{actor,message:'托管来信 '+phase});if(legacyRelease)(report.sends??=[]).push({phase,status:result?.status,reason:result?.reason,launch_precondition:result?.launch_precondition,message_id:result?.message_id,delivery_state:result?.delivery_state,notes:result?.notes});if(legacyRelease&&result?.status==='launch_precondition')throw Error('旧版协调器拒绝新建后台：'+JSON.stringify(result.launch_precondition));}

async function ready(){await wait(async()=>{const s=await status(),p=s.peers.find(p=>p.id===s.pair?.claude);peerId=p?.id;sessionId=p?.sessionId;const reply=s.messages.find(m=>m.body==='托管回复 '+phase),health=peerId?claudeChild(bridge,peerId)?.health:undefined;return p?.state==='ready'&&reply&&health?.state==='ready'&&health.lastEventAt>=reply.createdAt&&s.endpoints.some(e=>e.peerId===peerId&&e.active&&e.questionSupport);});}

function assertInProcessWorker(runtime){assert.equal(runtime.entry,path.join(root,'dist','cli.js'));assert.equal(runtime.buildId,undefined);}

function assertBrokerWorker(worker){
 const reference=readdirSync(bridge+'/run').find(n=>n.startsWith('runtime-'+worker.pid+'-'));assert.ok(reference,'协调器重启的 worker 未登记运行记录');
 const runtime=JSON.parse(readFileSync(bridge+'/run/'+reference,'utf8'));
 if(report.buildId)assert.equal(runtime.buildId,report.buildId);else assert.equal(runtime.entry,path.join(root,'dist','cli.js'));
 report.steps.push(report.buildId?'协调器重启的 worker 来自已安装发布版':'协调器重启的 worker 来自本检出构建');
}

async function postUpdatePing(previous){try{return await brokerCall('ping');}catch(error){
 const run=bridge+'/run',short=file=>typeof file==='string'?path.basename(path.dirname(file))+'/'+path.basename(file):undefined;
 const procRole=pid=>{try{const args=readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0').filter(Boolean),entry=args.findIndex(arg=>/(nxbridge\.mjs|cli\.js)$/.test(arg));return{entry:short(args[entry]),role:entry>=0?args[entry+1]:undefined,start:readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1]?.split(' ')[19]};}catch(failure){return{error:String(failure?.code??failure)};}};
 const runtimes=existsSync(run)?readdirSync(run).filter(name=>/^runtime-.*\.json$/.test(name)).map(name=>{try{const value=JSON.parse(readFileSync(run+'/'+name,'utf8'));return{file:name,role:value.role,pid:value.pid,generation:value.generation,buildId:value.buildId,entry:short(value.entry),alive:liveProcess(value.pid)};}catch(failure){return{file:name,error:String(failure)};}}):[];
 let owner;try{const {probeBrokerOwner}=await import(base+'ipc/broker-owner.js'),probe=probeBrokerOwner(bridge),value=probe.owner;owner={state:probe.state,pid:value?.pid,startedAt:value?.startedAt,ownerState:value?.state,generation:value?.generation,failure:value?.failure};}catch(failure){owner={error:String(failure)};}
 const retained=(/PID ([\d, ]+)/.exec(String(error?.message??''))?.[1]??'').split(/[, ]+/).filter(Boolean).map(Number);
 report.postUpdatePing={code:error?.code,message:String(error?.message??error).slice(0,600),previousPid:previous.pid,previousAlive:liveProcess(previous.pid),socket:existsSync(run+'/broker.sock'),
  retained:retained.map(pid=>({pid,alive:liveProcess(pid),...procRole(pid)})),runtimes,owner,runFiles:existsSync(run)?readdirSync(run):[],updateLog:existsSync(run+'/broker-update.log')?readFileSync(run+'/broker-update.log','utf8').slice(-4000):'',brokerLog:existsSync(run+'/broker.log')?readFileSync(run+'/broker.log','utf8').slice(-3000):''};
 throw error;}}
function recoveryIncident(){return readSetting(managedRecoveryKey(peerId));}
function readSetting(key){
 const db=new DatabaseSync(bridge+'/nxbridge.db',{readOnly:true});
 try{const row=db.prepare('SELECT value FROM settings WHERE key=?').get(key);return row?JSON.parse(row.value):undefined;}
 finally{db.close();}
}
async function nativeStopProof(record){
 const snapshot=()=>status().then(s=>({endpoint:s.endpoints.find(e=>e.peerId===peerId&&e.active&&e.pid===record.native.pid),reply:s.messages.find(m=>m.body==='托管回复 '+phase)}));
 let endpoint,reply;
 for(let i=0;i<50;i++){
  ({endpoint,reply}=await snapshot());
  if(existsSync(stopProofFile)&&endpoint?.nativeBackground?.tasks!==undefined&&endpoint.nativeBackground.crons!==undefined)break;
  await new Promise(r=>setTimeout(r,100));
 }
 const native=existsSync(stopProofFile)?JSON.parse(readFileSync(stopProofFile,'utf8')):null;
 const init=readFileSync(nativeOutput,'utf8').split('\n').flatMap(line=>{try{const value=JSON.parse(line);return value.type==='system'&&value.subtype==='init'?value.mcp_servers??[]:[];}catch{return[];}});
 report.stopProof={native,endpoint:endpoint?.nativeBackground,nativeHealth:endpoint?.nativeHealth,mcp:init.find(item=>item.name==='stop-proof')};
 assert.equal(report.stopProof.mcp?.status,'connected','真实后台没有连接验收 MCP');
 assert.deepEqual(native,{sessionId,tasks:0,crons:0},'真实托管 Claude Stop 未提供完整空闲计数');
 assert.equal(endpoint.nativeBackground.tasks,0);
 assert.equal(endpoint.nativeBackground.crons,0);
 assert.ok(endpoint.nativeBackground.observedAt>=reply.createdAt,'计数来自首轮完成前的旧状态');
 report.steps.push('真实托管 Claude 首轮结束后，原生 Stop 与协调器均观察到零后台任务、零定时任务');
}
async function foregroundResume(){foregroundTty=true;foregroundOutput='';foregroundErrors='';const quote=v=>"'"+v.replaceAll("'","'\\''")+"'",entry=process.argv[3]?bridge+'/bin/nxbridge.cjs':base+'cli.js';foreground=spawn('/usr/bin/script',['-q','-e','-c','stty rows 35 cols 120; exec '+quote(process.execPath)+' '+quote(entry)+' open claude','/dev/null'],{cwd:directory,env:{...env,TERM:'xterm-256color'},stdio:['pipe','pipe','pipe']});const run={startedAt:Date.now()};(report.foregroundRuns??=[]).push(run);foreground.on('exit',(code,signal)=>{run.exitAt=Date.now();run.code=code;run.signal=signal;run.output=foregroundOutput.slice(-400);});foreground.stdout.on('data',chunk=>{const value=chunk.toString();foregroundOutput=(foregroundOutput+value).slice(-5000);if(value.includes('\x1b[6n'))foreground.stdin.write('\x1b[1;1R');if(value.includes('\x1b[c'))foreground.stdin.write('\x1b[?1;2c');});foreground.stderr.on('data',chunk=>foregroundErrors=(foregroundErrors+chunk.toString()).slice(-2000));await wait(async()=>claudeChild(bridge,peerId)?.phase==='user'&&(await status()).endpoints.some(e=>e.peerId===peerId&&e.active&&e.pid===claudeChild(bridge,peerId)?.foreground?.pid&&e.questionSupport===true));}
async function endForeground(){
 const p=foreground,closed=new Promise(r=>p.once('close',r));
 if(foregroundTty)p.stdin.write('/exit\r');else p.stdin.end();
 let timeout;
 try{await Promise.race([closed,new Promise((_,reject)=>timeout=setTimeout(()=>reject(Error('前台退出超时')),12000))]);}
 finally{clearTimeout(timeout);}
 foreground=undefined;
 await wait(async()=>{
  const s=await status(),member=s.peers.find(p=>p.id===peerId);
  return member?.owner==='nxbridge'&&member.state==='offline'&&claudeChild(bridge,peerId)?.phase==='stopped'&&!readSetting('takeover:'+peerId);
 });
 const s=await status(),member=s.peers.find(p=>p.id===peerId);
 assert.equal(member.sessionId,sessionId);assert.equal(claudeChild(bridge,peerId).sessionId,sessionId);
 assert.equal(s.pair.id,report.pairId);assert.equal(s.pair.claude,peerId);assert.ok(!s.pair.paused);
 assert.ok(!s.endpoints.some(e=>e.peerId===peerId&&e.active));
 assert.doesNotMatch(foregroundOutput+foregroundErrors,/没能确认.*接管窗口已经关闭|归还待核对|confirm-closed/);
 assert.equal(existsSync(directory+'/must-not-exist'),false,'接管和退出不能替用户批准或重做原工具');
 if(foregroundTty)report.steps.push('实际 PTY 中运行 nxbridge open claude，经配置包装器进入原生 TUI，并由 /exit 归还所有权');
}
async function failureFacts(){
 if(existsSync(directory+'/effort-command-proof.json'))report.nativeEffortEvidence=JSON.parse(readFileSync(directory+'/effort-command-proof.json','utf8'));
 report.brokerLog=existsSync(bridge+'/run/broker.log')?readFileSync(bridge+'/run/broker.log','utf8').slice(-6000):'';
 const store=Store.openMaintenance(bridge+'/nxbridge.db');
 try{const events=store.events(0,100000);report.diagnostics=events.filter(event=>/mod\.|question\.|context\.|claude\.|message\./.test(event.type)).slice(-80);report.recentEvents=events.slice(-60);report.modDiagnostic=peerId?store.setting('modReceiptDiagnostic:'+peerId):undefined;if(legacyRelease&&peerId){
   const endpoint=store.endpoint(peerId);
   report.migrationState={transport:store.setting('transportMigration:'+peerId),refresh:store.setting('modReloadRestart:'+peerId),
    recovery:store.setting(managedRecoveryKey(peerId)),permission:endpoint?.nativePermission,decision:endpoint?.nativeDecision,inbound:endpoint?.nativeInbound};
  }if(legacyRelease){try{const pid=peerId&&claudeChild(bridge,peerId)?.native?.pid;if(pid)report.nativeChildren=readFileSync('/proc/'+pid+'/task/'+pid+'/children','utf8').trim().split(/\s+/).filter(Boolean).map(child=>{try{return{pid:Number(child),argv:readFileSync('/proc/'+child+'/cmdline','utf8').split('\0').filter(Boolean).map(arg=>arg.startsWith('/')?path.basename(arg):arg).slice(0,6)};}catch(failure){return{pid:Number(child),error:String(failure?.code??failure)};}});}catch(failure){report.nativeChildren={error:String(failure?.code??failure)};}report.legacyEvents=store.events(0,100000).slice(-40);report.legacyRun=existsSync(bridge+'/run')?readdirSync(bridge+'/run'):[];report.legacyBackground=existsSync(bridge+'/claude-background.json')?readFileSync(bridge+'/claude-background.json','utf8'):undefined;}if(peerId)report.recovery=store.setting(managedRecoveryKey(peerId));}finally{store.close();}
 report.nativeErrors=existsSync(nativeErrors)?readFileSync(nativeErrors,'utf8').slice(-4000):'';
 report.nativeInit=existsSync(nativeOutput)?readFileSync(nativeOutput,'utf8').split('\n').flatMap(line=>{try{const value=JSON.parse(line);return value.type==='system'&&value.subtype==='init'?[{plugins:value.plugins,errors:value.errors,mcpServers:value.mcp_servers}]:[];}catch{return[];}}):[];
 report.toolResults=requests.flatMap(request=>(request.messages??[]).flatMap(message=>Array.isArray(message.content)?message.content:[]).filter(value=>value.type==='tool_result'));
 report.nativeDebug=existsSync(nativeDebug)?readFileSync(nativeDebug,'utf8').split('\n').filter(line=>/module|\bmod\b|error|hooks/i.test(line)).slice(-50).join('\n'):'';
}
async function exerciseLifecycle(){

 let legacy;
 if(!profileOnly&&!legacyRelease){
  const store=new Store(bridge+'/nxbridge.db');
  try{legacy=store.placeholder('claude',directory);}finally{store.close();}
 }
 if(process.argv[3]){const {stdout}=await promisify(execFile)(node,[legacyRelease?legacyPublish:process.argv[3],'setup','--claude-command',node,'--claude-command-arg',wrapper,...(profileOnly?['--claude-command-arg','--settings','--claude-command-arg',JSON.stringify({env:{NXBRIDGE_PROFILE_SENTINEL:'preserved'}})]:[]),'--claude-home',claudehome,'--codex-home',home+'/.codex'],{env,cwd:directory,timeout:80000,maxBuffer:8*1024*1024});const installed=JSON.parse(stdout);assert.equal(installed.installed,true);report.buildId=installed.runtime.buildId;report.steps.push('共享 ZIP 独立安装并通过实际发布入口启动托管后端');}
 const native=await processIdentity(process.pid),source=await brokerCall('register',{host:'codex',sessionId:actor.sessionId,cwd:directory,name:'验收发送方',kind:'root',permission:'prompting',endpoint:{mode:'embedded',address:'',epoch:'child-lifecycle',pid:native.pid,procStart:native.startedAt}});
 if(profileOnly){
  const selection=await brokerCall('pair.code',{actor});
  const receipt=await brokerCall('pair.selection.commit',{actor,selection_id:selection.selection_id,action:'create'});
  if(rootPrecondition){
   assert.equal(receipt.status,'launch_precondition');
   assert.equal(receipt.launch_precondition.code,'claude_bypass_root_env');
   assert.equal(requests.length,0);
   report.steps.push('显式禁用时保留 root 启动限制，未发模型请求');
   return;
  }
  assert.equal(receipt.status,'paired',JSON.stringify(receipt.launch_precondition));
  if(rootLaunch){
   await wait(async()=>{
    const snapshot=await status(),member=snapshot.peers.find(p=>p.owner==='nxbridge'&&p.host==='claude');
    const endpoint=member&&snapshot.endpoints.find(e=>e.active&&e.peerId===member.id);
    if(!member?.sessionId||!endpoint?.questionSupport||!endpoint.modRevision||!snapshot.pair)return false;
    report.sessionId=member.sessionId;return true;
   });
   assert.equal(process.env.IS_SANDBOX,undefined);
   assert.equal(requests.length,0);
   report.steps.push('真实后台完成原生会话、插件登记与组队，未发模型请求');
   return;
  }
  report.steps.push('经真实 broker create 逐字段采用默认模型与推理强度，并在首份任务前核验');
 }else if(legacyRelease){

  report.steps.push('旧版协调器收到第一封来信后自行创建托管后台');
 }else{

  const {ensureClaudeChild}=await import(base+'hosts/claude/claude-child.js');
  const child=await ensureClaudeChild(bridge,config,legacy);
  const owned=await brokerCall('register',child.registration);
  assert.equal(owned.id,legacy.id);assert.equal(owned.owner,'nxbridge');assert.equal(owned.sessionId,child.sessionId);
  await brokerCall('pair',{claude:owned.id,codex:source.id});
 }
 if(profileOnly){await wait(async()=>(await brokerCall('partner.profile',{actor,action:'get'})).status==='applied');const initial=await brokerCall('partner.profile',{actor,action:'get'});assert.equal(initial.requested.model,'sonnet');assert.equal(initial.effective.effort,'low');report.initialProfile=initial.effective;const changed=await brokerCall('partner.profile',{actor,action:'set',effort:'medium'});assert.equal(changed.status,'applied',JSON.stringify(changed));assert.equal(changed.effective.effort,'medium');assert.equal(requests.length,0);report.steps.push('首份任务前回读启动别名与推理强度，并在无 turn 快照时切换设置，未发模型请求');}
 await send();await ready();let record=claudeChild(bridge,peerId);assert.equal(record.phase,'active');const initialInbox=legacyRelease?record.registration.endpoint.address:inboxPath(record);assert.notEqual(record.worker.pid,record.native.pid);assert.equal(record.native.parentPid,record.wrapper.pid);const reference=readdirSync(bridge+'/run').find(n=>n.startsWith('runtime-'+record.worker.pid+'-'));assert.ok(reference);const workerRuntime=JSON.parse(readFileSync(bridge+'/run/'+reference,'utf8'));if(profileOnly||legacyRelease){if(report.buildId)assert.equal(workerRuntime.buildId,report.buildId);}else assertInProcessWorker(workerRuntime);report.sessionId=sessionId;report.pairId=(await status()).pair.id;report.steps.push('包装器拒绝 native bg，托管 worker 发布 inbox 并完成真实模型→Mod 回信；工作进程登记运行时引用');
 if(migrationProof){
  assert.ok(lstatSync(initialInbox).isSocket());assert.ok(lstatSync(record.address).isSocket());
  const {persistentTransportPath}=await import(base+'broker/recovery/transport-migration.js');
  legacyPaths=[initialInbox,record.address].filter(file=>!persistentTransportPath(bridge,file,home)).sort();
  report.legacyTransport={inbox:initialInbox,control:record.address,paths:legacyPaths};
  assert.ok(legacyPaths.length,'旧版后台没有位于临时目录的连接，无法验收迁移：'+JSON.stringify(report.legacyTransport));
  assert.ok(legacyPaths.includes(initialInbox),'旧版后台收件不在临时目录，没覆盖要迁移的旧情形：'+JSON.stringify(report.legacyTransport));
  report.steps.push('旧版 Claude 不支持持久收件参数时，真实旧版协调器沿用宿主默认收件位置');
  await nativeStopProof(record);
  const old=record,initial=await status(),initialPeer=initial.peers.find(p=>p.id===peerId);
  const originalRequest=requests.find(r=>r.tools?.some(t=>t.name==='ListAgents'));
  assert.ok(originalRequest?.model);const originalEffort=originalRequest.output_config?.effort;assert.equal(originalEffort,'medium','旧版应按配置的非推荐推理强度建后台');


  writeConfiguration(bridge,[{key:'partners.claude.effort'}],'setup');assert.equal(loadConfig(bridge).partnerProfiles?.claude?.effort,undefined);
  report.steps.push('旧版按配置的非推荐推理强度建后台，随后撤掉该配置');
  const initialEndpoint=initial.endpoints.find(e=>e.peerId===peerId&&e.active);
  const projectRoot=path.join(claudehome,'projects');
  const transcript=initialEndpoint.nativeSession?.transcriptPath??readdirSync(projectRoot,{withFileTypes:true})
    .filter(project=>project.isDirectory()).map(project=>path.join(projectRoot,project.name,sessionId+'.jsonl')).find(file=>existsSync(file));
  assert.ok(transcript&&existsSync(transcript),'真实历史路径必须可读取');
  const history=readFileSync(transcript,'utf8'),recoveryKey='managedRecovery:'+peerId;
  const fact=key=>{const store=Store.openMaintenance(bridge+'/nxbridge.db');try{return store.setting(key);}finally{store.close();}};
  const crashBefore=fact(recoveryKey)?.attempts??[],migration=()=>fact('transportMigration:'+peerId);
  const oldEndpoint=async()=>(await status()).endpoints.find(e=>e.peerId===peerId&&e.active&&e.pid===old.native.pid);
  phase++;toolMode='CronCreate';await send();await wait(async()=>{assert.deepEqual(errors,[]);return !!scheduledId&&(await oldEndpoint())?.nativeBackground?.crons===1;});
  report.steps.push('真实托管 Claude 调用 CronCreate，原生 Stop 如实发布一个会话定时任务');
  phase++;toolMode='reply';hold=true;await send();await wait(async()=>typeof release==='function'&&(await status()).peers.find(p=>p.id===peerId)?.state==='busy');
  const originalBusy=await status(),newEntry=process.argv[3],ping=await brokerCall('ping'),heldRequests=requests.length;

  rmSync(legacyCliMarker);
  const {stdout}=await promisify(execFile)(node,[newEntry,'update','--from',path.dirname(newEntry)],{env,cwd:directory,timeout:80000,maxBuffer:8*1024*1024});report.updateOutput=(()=>{try{const value=JSON.parse(stdout);for(const key of ['launches','runtimeLaunches','versions','retainedRuntimes','preflight','compatibility','bin','marketplace','command'])delete value[key];return value;}catch{return stdout.slice(0,6000);}})();
  const upgraded=JSON.parse(stdout);assert.equal(upgraded.installed,true);assert.notEqual(upgraded.runtime.buildId,report.buildId);assert.equal(upgraded.runtime.previous?.buildId,report.buildId);assert.notEqual((await postUpdatePing(ping)).pid,ping.pid);
  assert.equal((await status()).pair.id,originalBusy.pair.id);assert.ok(liveProcess(old.worker.pid)&&liveProcess(old.native.pid));
  const workerStatus=await childCall(bridge,old,'status');
  assert.equal(workerStatus.worker.startedAt,old.worker.startedAt);assert.equal(workerStatus.native.startedAt,old.native.startedAt);
  assert.equal(requests.length,heldRequests,'协调器升级未重复提交正在运行的真实轮次');
  await wait(()=>migration()?.code==='session_busy');assert.equal(migration().attempts,0);report.steps.push('从真实旧版升级，忙碌轮次和原 worker/native 保持运行，未消费迁移额度');
  hold=false;release();release=undefined;await ready();
  await wait(()=>migration()?.code==='claude_inbox_scheduled_work');
  assert.equal(migration().attempts,0);assert.ok(liveProcess(old.worker.pid)&&liveProcess(old.native.pid));
  report.steps.push('原会话虽空闲仍有真实定时任务，升级保留进程及任务');
  phase++;toolMode='CronDelete';await send();
  await wait(async()=>{assert.deepEqual(errors,[]);const ep=await oldEndpoint();return ep?.nativeBackground?.crons===0&&ep.nativeBackground.tasks===0;});
  report.steps.push('原生 CronDelete 完成后发布零后台任务和零定时任务');
  const lastOld=await status(),messageFacts=s=>s.messages.filter(m=>m.to===peerId||m.from===peerId).map(m=>[m.id,m.body,m.attempts,m.state]);
  const priorFacts=messageFacts(lastOld),callsBefore=requests.length;
  await wait(()=>migration()?.state==='ready');
  const settled=migration(),current=claudeChild(bridge,peerId),after=await status(),afterPeer=after.peers.find(p=>p.id===peerId);
  assert.equal(settled.attempts,1);assert.deepEqual(settled.paths,legacyPaths);
  assert.equal(settled.source.address,initialInbox);assert.equal(settled.replacement.address,inboxPath(current));
  assert.notEqual(current.worker.pid,old.worker.pid);assert.notEqual(current.native.pid,old.native.pid);assert.equal(liveProcess(old.worker.pid),false);assert.equal(liveProcess(old.native.pid),false);
  assert.equal(path.dirname(current.address),persistentSocketDirectory(bridge,path.basename(current.address)));assert.ok(lstatSync(current.address).isSocket());
  assert.equal(current.sessionId,report.sessionId);assert.equal(after.pair.id,report.pairId);assert.equal(afterPeer.owner,'nxbridge');assert.equal(afterPeer.permission,initialPeer.permission);
  assert.equal(current.modelProfile?.model,originalRequest.model);assert.equal(current.modelProfile?.effort,originalEffort);
  assert.deepEqual(fact(recoveryKey)?.attempts??[],crashBefore);assert.deepEqual(messageFacts(after),priorFacts);assert.equal(requests.length,callsBefore);
  assert.ok(readFileSync(transcript,'utf8').startsWith(history),'原会话历史前缀必须在');
  phase++;toolMode='reply';await send();await ready();assert.equal(sessionId,report.sessionId);
  assert.equal(requests.findLast(r=>r.tools?.some(t=>t.name==='ListAgents')).model,originalRequest.model);
  assert.equal(requests.findLast(r=>r.tools?.some(t=>t.name==='ListAgents')).output_config?.effort,originalEffort);
  assert.equal(migration().attempts,1);
  report.migration={before:old.native.pid,after:current.native.pid,attempts:settled.attempts,crashAttempts:crashBefore.length};report.steps.push('原生空闲后只迁移一次，旧进程退出，原会话、配对、历史、权限和消息账本保持，下一条来信正常送达');
 }else if(upgradeAdopt){

  const {persistentTransportPath}=await import(base+'broker/recovery/transport-migration.js'),{MOD_REVISION}=await import(base+'mod-revision.js');
  const transport={inbox:initialInbox,control:record.address};report.legacyTransport=transport;
  assert.deepEqual(Object.values(transport).filter(file=>!persistentTransportPath(bridge,file,home)),[],'旧版后台仍有临时目录连接：'+JSON.stringify(transport));
  report.steps.push('真实旧版后台的收件与控制均在持久目录');
  const old=record,initial=await status(),initialPeer=initial.peers.find(p=>p.id===peerId),initialEndpoint=initial.endpoints.find(e=>e.peerId===peerId&&e.active);
  const projectRoot=path.join(claudehome,'projects');
  const transcript=initialEndpoint?.nativeSession?.transcriptPath??readdirSync(projectRoot,{withFileTypes:true})
    .filter(project=>project.isDirectory()).map(project=>path.join(projectRoot,project.name,sessionId+'.jsonl')).find(file=>existsSync(file));
  assert.ok(transcript&&existsSync(transcript),'真实历史路径必须可读取');
  const history=readFileSync(transcript,'utf8');
  const fact=key=>{const store=Store.openMaintenance(bridge+'/nxbridge.db');try{return store.setting(key);}finally{store.close();}};
  const crashBefore=fact(managedRecoveryKey(peerId))?.attempts??[],messageFacts=s=>s.messages.filter(m=>m.to===peerId||m.from===peerId).map(m=>[m.id,m.body,m.attempts,m.state]);
  const priorFacts=messageFacts(initial),callsBefore=requests.length,newEntry=process.argv[3],ping=await brokerCall('ping');
  const {stdout}=await promisify(execFile)(node,[newEntry,'update','--from',path.dirname(newEntry)],{env,cwd:directory,timeout:80000,maxBuffer:8*1024*1024});report.updateOutput=(()=>{try{const value=JSON.parse(stdout);for(const key of ['launches','runtimeLaunches','versions','retainedRuntimes','preflight','compatibility','bin','marketplace','command'])delete value[key];return value;}catch{return stdout.slice(0,6000);}})();
  const upgraded=JSON.parse(stdout);assert.equal(upgraded.installed,true);assert.notEqual(upgraded.runtime.buildId,report.buildId);assert.equal(upgraded.runtime.previous?.buildId,report.buildId);assert.notEqual((await postUpdatePing(ping)).pid,ping.pid);
  assert.equal((await status()).pair.id,report.pairId);report.steps.push('从真实旧版升级，配对保持，新协调器接管');

  const runtimeBuild=worker=>{const name=readdirSync(bridge+'/run').find(n=>n.startsWith('runtime-'+worker.pid+'-'));assert.ok(name,'worker 未登记运行记录');return JSON.parse(readFileSync(bridge+'/run/'+name,'utf8')).buildId;};

  const updatedAt=Date.now(),end=updatedAt+300000;let converged;
  while(!converged){
   const s=await status(),endpoint=s.endpoints.find(e=>e.peerId===peerId&&e.active),child=claudeChild(bridge,peerId),pending=fact('modReloadRestart:'+peerId);
   assert.equal(fact('transportMigration:'+peerId)??undefined,undefined,'持久连接不应进入连接迁移');
   assert.equal(requests.length,callsBefore,'升级与插件收敛期间不得重放或新增模型请求');

   if(pending?.phase==='failed'&&!(report.refreshFailures??=[]).some(item=>item.at===pending.at&&item.code===pending.code))
    report.refreshFailures.push({sinceUpdateMs:Date.now()-updatedAt,at:pending.at,code:pending.code,failureSource:pending.failureSource,launchOutcomeUnknown:pending.launchOutcomeUnknown,recoveryId:pending.recoveryId,child:child&&{phase:child.phase,worker:child.worker?.pid,native:child.native?.pid},recovery:fact(managedRecoveryKey(peerId))});
   const kept=child?.worker?.pid===old.worker.pid&&child?.worker?.startedAt===old.worker.startedAt;
   if(endpoint?.modRevision===MOD_REVISION&&child?.phase==='active'&&child.registration&&endpoint.pid===child.native?.pid&&(kept||pending?.phase==='ready'))converged={endpoint,child};
   else if(Date.now()>end)throw Error('插件未收敛到当前修订 '+JSON.stringify({modRevision:endpoint?.modRevision,target:MOD_REVISION,refresh:fact('modReloadRestart:'+peerId),child:child&&{phase:child.phase,worker:child.worker?.pid,native:child.native?.pid}}));
   else await new Promise(r=>setTimeout(r,500));
  }
  const current=converged.child,refresh=fact('modReloadRestart:'+peerId),sameWorker=current.worker.pid===old.worker.pid&&current.worker.startedAt===old.worker.startedAt;
  if(sameWorker){
   assert.equal(current.native.pid,old.native.pid);assert.equal(current.native.startedAt,old.native.startedAt);assert.equal(runtimeBuild(current.worker),report.buildId);
   report.upgradeAdopt={outcome:'in_place',worker:current.worker.pid};report.steps.push('插件原地重载到当前修订，原 worker 与原生进程同代保留');
  }else{
   assert.equal(refresh?.phase,'ready',JSON.stringify(refresh));assert.ok(refresh.committed);
   assert.equal(liveProcess(old.worker.pid),false);assert.equal(liveProcess(old.native.pid),false);assert.equal(runtimeBuild(current.worker),upgraded.runtime.buildId);
   report.upgradeAdopt={outcome:'owned_refresh',before:old.worker.pid,after:current.worker.pid,refreshStartMs:refresh.startedAt-updatedAt,readyMs:Date.now()-updatedAt};report.steps.push('原地重载未完成，空闲且无定时任务后协调器托管刷新为新版 worker');
  }
  const after=await status(),afterPeer=after.peers.find(p=>p.id===peerId);
  assert.equal(current.sessionId,report.sessionId);assert.equal(after.pair.id,report.pairId);assert.equal(afterPeer.owner,'nxbridge');assert.equal(afterPeer.permission,initialPeer.permission);
  assert.deepEqual(fact(managedRecoveryKey(peerId))?.attempts??[],crashBefore);assert.deepEqual(messageFacts(after),priorFacts);assert.equal(requests.length,callsBefore);
  assert.ok(readFileSync(transcript,'utf8').startsWith(history),'原会话历史前缀必须在');
  phase++;toolMode='reply';await send();await ready();assert.equal(sessionId,report.sessionId);
  report.steps.push('原会话、配对、历史、权限和消息账本保持，未迁移连接也未重放，下一条来信正常送达');
 }else if(stopProofOnly){
  await nativeStopProof(record);
 }else if(profileOnly){
  const settingsBefore=readFileSync(claudehome+'/settings.json','utf8'),main=()=>requests.filter(request=>request.tools?.some(tool=>tool.name==='ListAgents'));
  assert.equal(main()[0].model,report.initialProfile.model);assert.equal(main()[0].output_config?.effort,'medium');
  const choice={model:'opus',effort:'high'},changed=await brokerCall('partner.profile',{actor,action:'set',...choice}),chosen=changed.effective;
  assert.equal(changed.status,'applied',JSON.stringify(changed));assert.deepEqual(changed.requested,choice);assert.match(chosen.model,/^claude-opus-/);assert.equal(chosen.effort,choice.effort);assert.equal(changed.session_id,sessionId);
  phase++;await send();await ready();assert.equal(main().at(-1).model,chosen.model);assert.equal(main().at(-1).output_config?.effort,chosen.effort);assert.equal(readFileSync(claudehome+'/settings.json','utf8'),settingsBefore);report.steps.push('真实控制接口切换双字段并回读，下一轮请求采用新配置且不改用户设置');
  const beforeTakeover=requests.length;writeFileSync(claudehome+'/settings.json',JSON.stringify({...JSON.parse(settingsBefore),model:'sonnet',effortLevel:'low'}));
  try{await foregroundResume();await wait(async()=>{const endpoint=(await status()).endpoints.find(endpoint=>endpoint.peerId===peerId&&endpoint.active);return endpoint?.nativeProfile?.model===chosen.model&&endpoint.nativeProfile.effective?.effort===chosen.effort;});assert.equal(requests.length,beforeTakeover);
   foreground.stdin.write('/effort medium\r');await wait(()=>existsSync(directory+'/effort-command-proof.json'));report.nativeEffortEvidence=JSON.parse(readFileSync(directory+'/effort-command-proof.json','utf8'));await wait(async()=>{const endpoint=(await status()).endpoints.find(endpoint=>endpoint.peerId===peerId&&endpoint.active);return endpoint?.nativeProfile?.runtimeEffort==='medium';});assert.equal(requests.length,beforeTakeover,'用户 /effort 与只读观察不应请求模型');await endForeground();chosen.effort='medium';const profile=claudeChild(bridge,peerId).modelProfile;assert.equal(profile.model,chosen.model);assert.equal(profile.effort,chosen.effort);

   const returned=await brokerCall('partner.profile',{actor,action:'get'});
   assert.deepEqual(returned.requested,{model:choice.model,effort:chosen.effort});
   assert.equal(returned.effective.model,chosen.model);assert.equal(returned.effective.effort,chosen.effort);
  }finally{writeFileSync(claudehome+'/settings.json',settingsBefore);}
  phase++;await send();await ready();assert.equal(main().at(-1).model,chosen.model);assert.equal(main().at(-1).output_config?.effort,chosen.effort);report.steps.push('自定义 --settings 保留；默认值漂移时前台继承原配置，/effort 修改后不发模型请求直接退出，归还后的下一轮保留实际强度');
  const oldNative=claudeChild(bridge,peerId).native;await stopOwnedProcess(oldNative,{force:true});await wait(()=>claudeChild(bridge,peerId)?.native?.pid!==oldNative.pid);phase++;await send();await ready();assert.equal(claudeChild(bridge,peerId).sessionId,sessionId);assert.equal(main().at(-1).model,chosen.model);assert.equal(main().at(-1).output_config?.effort,chosen.effort);report.steps.push('冷恢复通过启动参数保留会话基线，原会话和配对均不变');
  phase++;hold=true;await send();await wait(()=>typeof release==='function');const next={model:'claude-sonnet-4-6',effort:'medium'},queued=await brokerCall('partner.profile',{actor,action:'set',...next});assert.equal(queued.status,'pending');assert.equal(main().at(-1).model,chosen.model);hold=false;release();release=undefined;await ready();await wait(async()=>(await brokerCall('partner.profile',{actor,action:'get'})).status==='applied');phase++;await send();await ready();assert.equal(main().at(-1).model,next.model);assert.equal(main().at(-1).output_config?.effort,next.effort);report.steps.push('忙碌轮次保留旧设置，空闲后应用新选择');

  const extended=await brokerCall('partner.profile',{actor,action:'set',effort:'max'});
  assert.equal(extended.requested.effort,'max');assert.equal(extended.delivery_held,false);
  if(extended.status==='failed'){
   assert.equal(extended.error.code,'claude_control_rejected');assert.equal(extended.effective.effort,next.effort);
  }else{
   assert.equal(extended.status,'applied');assert.ok(extended.effective.effort==='max'||extended.warnings?.length,JSON.stringify(extended));
  }
  await assert.rejects(brokerCall('partner.profile',{actor,action:'set',effort:-1}),{code:'invalid_arguments'});
  const reset=await brokerCall('partner.profile',{actor,action:'reset'});assert.deepEqual(reset.requested,{});assert.equal(reset.effective.model,next.model);assert.equal(reset.effective.effort,extended.effective.effort);assert.equal(readFileSync(claudehome+'/settings.json','utf8'),settingsBefore);assert.equal((await status()).pair.id,report.pairId);report.steps.push('原生回读新强度，非法强度明确拒绝，清除选择保持当前设置且用户默认值不变');
 }else{
 phase++;hold=true;await send();await wait(()=>typeof release==='function');
 await assert.rejects(brokerCall('open',{host:'claude',...await windowRequest()}),{code:'claude_turn_busy'});
 const ping=await brokerCall('ping');await stopOwnedProcess({pid:ping.pid,startedAt:ping.runtime.generation},{force:true});await wait(async()=>{try{return(await brokerCall('ping')).pid!==ping.pid;}catch{return false;}});assert.ok(liveProcess(record.worker.pid)&&liveProcess(record.native.pid));assert.equal((await status()).pair.id,report.pairId);report.steps.push('忙碌时 broker 崩溃重建，worker/native 存活且配对不变');hold=false;release();release=undefined;await ready();
 phase++;const old=record.native.pid;await stopOwnedProcess(record.native,{force:true});await wait(()=>claudeChild(bridge,peerId)?.native?.pid!==old);await send();await ready();record=claudeChild(bridge,peerId);assert.notEqual(record.native.pid,old);assert.equal(record.sessionId,sessionId);assert.notEqual(inboxPath(record),initialInbox);const crash=recoveryIncident();assert.equal(crash.attempts.length,1);report.steps.push('原生进程退出后同 ID 冷恢复并公布新的持久 inbox，旧消息不重放');
 phase++;toolMode='Bash';await send();
 await wait(()=>claudeChild(bridge,peerId)?.human?.tool==='Bash');
 await wait(async()=>(await status()).peers.find(p=>p.id===peerId).state==='needsHuman');
 const beforeApprovalTakeover=requests.length;await foregroundResume();assert.equal(requests.length,beforeApprovalTakeover);
 await endForeground();assert.equal(requests.length,beforeApprovalTakeover);
 report.steps.push('Bash 等待审批，前台接管同一会话并在退出时归还，无新模型请求');
 toolMode='reply';phase++;await send();await ready();assert.equal(claudeChild(bridge,peerId).sessionId,sessionId);
 report.steps.push('前台退出后下一条来信通过托管 worker 恢复同一会话');

 phase++;toolMode='AskUserQuestion';await send();
 const questionId=async()=>(await status()).questions.find(q=>q.from===peerId&&q.status==='pending')?.id;
 let askId;await wait(async()=>Boolean(askId=await questionId()));
 const escalated=await brokerCall('question.answer',{actor:{...actor,callId:'escalate-'+phase},
  input:{request_id:askId,action:'needs_user',rationale:'必须由用户作出原生选择'}});
 assert.equal(escalated.status,'needs_user');assert.equal(escalated.user_routed,false);
 const toolResult=body=>body.messages?.flatMap(m=>Array.isArray(m.content)?m.content:[])
  .find(v=>v.type==='tool_result'&&v.tool_use_id==='child-AskUserQuestion-'+phase);
 let followup;
 await wait(async()=>{
  const state=await status(),child=claudeChild(bridge,peerId),peer=state.peers.find(p=>p.id===peerId);
  assert.equal(child?.human,undefined,'后台提问不能打开不可见的原生表单');
  assert.notEqual(peer.state,'needsHuman');
  followup??=requests.find(toolResult);
  return followup&&peer.state==='ready'&&child?.health?.state==='ready';
 });
 const result=toolResult(followup);
 assert.equal(Boolean(result.is_error),false);
 assert.equal(result.content,'The user did not answer the questions.');
 const context=JSON.stringify([followup.messages,followup.system]);
 assert.ok(context.includes(askId));assert.match(context,/needs_user/);
 assert.equal((await status()).questions.find(q=>q.id===askId)?.status,'needs_user');
 report.steps.push('AskUserQuestion 保存为待用户决策，状态随工具结果返回，后台正常结束本轮');
 toolMode='reply';phase++;await send();await ready();assert.equal(claudeChild(bridge,peerId).sessionId,sessionId);
 phase++;hold=true;await send();await wait(()=>typeof release==='function');writeConfiguration(bridge,[{key:'hosts.claude.command',value:[directory+'/missing-claude']}],'setup');try{const entry=process.argv[3]?bridge+'/bin/nxbridge.cjs':base+'cli.js';const openStarted=Date.now();let openError;try{await promisify(execFile)(node,[entry,'open','claude','--interrupt'],{env,cwd:directory,timeout:20000});}catch(error){openError=error;}
   const openPhase=claudeChild(bridge,peerId)?.phase,openTakeover=readSetting('takeover:'+peerId);
   report.interruptedOpen={elapsedMs:Date.now()-openStarted,rejected:!!openError,code:openError?.code,signal:openError?.signal??null,killed:openError?.killed??false,stderr:String(openError?.stderr??'').slice(-3000),stdout:String(openError?.stdout??'').slice(-1500),phase:openPhase,takeover:openTakeover??null};

   const openEvents=(()=>{const store=Store.openMaintenance(bridge+'/nxbridge.db');try{return store.events(0,100000).filter(event=>event.created_at>=openStarted&&JSON.stringify(event.data??{}).includes(peerId)).map(event=>({type:event.type,at:event.created_at-openStarted}));}finally{store.close();}})();
   report.interruptedOpen.events=openEvents;
   const openCode=String(openError?.stderr??'').trim().split('\n').reverse().map(line=>{try{return JSON.parse(line).code;}catch{return undefined;}}).find(Boolean);
   report.interruptedOpen.errorCode=openCode;assert.equal(openCode,'launch_command_missing','前台接管失败的原因应是找不到宿主命令');
   assert.ok(openError,'缺少宿主命令时前台接管应失败退出');assert.ok(!openError.killed&&openError.signal==null,'前台接管超时被终止，不算预期的失败退出');
   assert.ok(openEvents.some(event=>event.type==='claude.handoff')&&openEvents.some(event=>event.type==='takeover.returned'),'前台接管应先成功交接、再因找不到宿主程序归还：'+JSON.stringify(openEvents));
   assert.equal(openPhase,'stopped');assert.ok(!openTakeover);const returned=(await status()).peers.find(p=>p.id===peerId);assert.equal(returned.owner,'nxbridge');assert.equal(returned.sessionId,sessionId);}finally{hold=false;release?.();release=undefined;writeConfiguration(bridge,[{key:'hosts.claude.command',value:[node,wrapper]}],'setup');}report.steps.push('busy --interrupt 后，前台程序不存在，未放行启动门，CLI 自动归还原会话所有权');
 phase++;await send();await ready();const afterHandbacks=recoveryIncident();assert.equal(afterHandbacks.id,crash.id);assert.deepEqual(afterHandbacks.attempts,crash.attempts);report.steps.push('前台归还与启动失败都能恢复同一会话，原故障仍只记录一次启动');
 const beforeWorker=claudeChild(bridge,peerId),countBefore=requests.length;await brokerCall('pause');await stopOwnedProcess(beforeWorker.worker,{force:true});await wait(()=>!liveProcess(beforeWorker.native.pid));assert.equal(requests.length,countBefore,JSON.stringify({phase,extra:requests.slice(countBefore).map(r=>({model:r.model,main:r.tools?.some(t=>t.name==='ListAgents'),messages:r.messages?.slice(-3).map(m=>({role:m.role,content:Array.isArray(m.content)?m.content.map(v=>({type:v.type,id:v.id,tool_use_id:v.tool_use_id,text:v.text?.slice(-300)})):String(m.content).slice(-300)}))})),record:claudeChild(bridge,peerId)}));assert.equal((await status()).pair.paused,true);await brokerCall('resume');await wait(()=>claudeChild(bridge,peerId)?.worker?.pid!==beforeWorker.worker.pid);phase++;await send();await ready();assert.equal(claudeChild(bridge,peerId).sessionId,sessionId);assertBrokerWorker(claudeChild(bridge,peerId).worker);const nextCrash=recoveryIncident();assert.equal(nextCrash.id,crash.id);assert.equal(nextCrash.attempts.length,2);report.steps.push('暂停期间 worker 退出不重放、不建副本；恢复后同 ID 接续并登记故障启动');
 }
}
try{
 await exerciseLifecycle();
 assert.deepEqual(errors,[]);report.requests=requests.length;report.passed=true;
}catch(e){report.passed=false;report.error=e.stack;try{await failureFacts();}catch(error){report.diagnosticError=String(error);}process.exitCode=1;}
finally{
 hold=false;release?.();foreground?.kill();

 try{
  report.processCleanup=await cleanupTestProcesses(directory);
  assert.deepEqual(report.processCleanup.notes,[]);
  if(ownRegistry&&path.dirname(ownRegistry)===path.resolve(tmpdir()))rmSync(ownRegistry,{recursive:true,force:true});
 }catch(e){report.passed=false;report.cleanupError=String(e);process.exitCode=1;}
 if(report.buildId)try{
  const {stdout}=await promisify(execFile)(process.execPath,[bridge+'/bin/nxbridge.cjs','uninstall','--purge'],{env,cwd:directory,timeout:80000,maxBuffer:4*1024*1024});
  report.uninstall=JSON.parse(stdout);assert.equal(report.uninstall.removed,true);
 }catch(e){report.passed=false;report.cleanupError=String(e);process.exitCode=1;}
 model.closeAllConnections();await new Promise(r=>model.close(r));
 writeFileSync(fixture.directory+'/child-lifecycle-report.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report,null,2));
}
