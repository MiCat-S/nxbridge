import assert from 'node:assert/strict';
import {mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {WindowRecovery} from '../broker/recovery/window-recovery.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ClaudeLineage,claudeForkParent} from '../hosts/claude/claude-lineage.js';
import {normalizedHome} from '../integration/hooks/session-bindings.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {type Actor,type RegisterInput} from '../types.js';
import type {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const first='11111111-1111-4111-8111-111111111111';
const second='22222222-2222-4222-8222-222222222222';
const third='33333333-3333-4333-8333-333333333333';
const forkArgs=(old:string,next:string)=>['claude','--session-id',next,'--fork-session','--resume',old];
function setup(t:Parameters<typeof fixture>[0]){
  const f=fixture(t,{implicit:'on-demand'}),home=temporary(t);
  const folder=path.join(home,'projects','test-project');
  mkdirSync(folder,{recursive:true});
  const files=(sessionId:string)=>path.join(folder,sessionId+'.jsonl');
  const input=(sessionId:string,pid:number,host:'claude'|'codex'='claude'):RegisterInput=>registration(host,sessionId,{
    endpoint:{mode:host==='claude'?'claude-inbox':'embedded',epoch:host+':'+pid,address:'test-'+pid,pid,
      procStart:'generation-'+pid,configHome:home,nativeSession:{transcriptPath:files(sessionId)}}
  });
  const states=new Map<number,'alive'|'dead'|'unknown'>([[10,'dead'],[20,'alive'],[30,'alive']]);
  const argv=new Map<string,string[]>();
  const recover=()=>new WindowRecovery(f.store,async requests=>requests.map(req=>states.get(req.pid)??'unknown'),
    undefined,undefined,undefined,new ClaudeLineage(async request=>argv.get(request.sessionId)??['claude']));
  return{...f,home,files,input,recover,states,argv};
}

function actor(store:Store,id:string,callId='call'):Actor{
  const peer=store.peer(id),binding=store.bindings.current(id)!;
  return{host:peer.host,sessionId:peer.sessionId!,memberId:id,callId,binding:{key:binding.key,epoch:binding.epoch}};
}

for(const evidence of ['argv','transcript','both','neither'] as const)test('Claude 会话续接证据 '+evidence,async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),original=actor(f.store,old.id),pair=f.store.pair(old.id,f.x.id);
  if(evidence!=='neither')writeFileSync(f.files(first),[
    JSON.stringify({type:'user',sessionId:first}),
    ...(evidence==='transcript'||evidence==='both'?[JSON.stringify({type:'continued-in',continuedInSessionId:second})]:[]),
  ].join('\n')+'\n','utf8');
  if(evidence==='argv'||evidence==='both')f.argv.set(second,forkArgs(f.files(first),second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  if(evidence==='neither'){
    assert.notEqual(next.id,old.id);assert.equal(next.kind,'root');
    assert.equal(f.store.cooperationFor(next.id),undefined);
  }else{
    assert.equal(next.id,old.id);assert.equal(next.kind,'fork');assert.equal(next.parentId,first);
    assert.throws(()=>f.store.resolve(original),{code:'stale_context'});
    await assert.rejects(recovery.register(f.input(first,10)),{code:'stale_context'});
  }
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

for(const paired of [false,true])test('Claude 两份日志都指向新会话，存在原搭档时由用户选择，已配对='+paired,async t=>{
  const f=setup(t),recovery=f.recover();
  for(const parent of [first,third]){
    const source=f.store.register(f.input(parent,parent===first?10:30));
    if(paired&&parent===first)f.store.pair(source.id,f.x.id);
    writeFileSync(f.files(parent),JSON.stringify({type:'continued-in',continuedInSessionId:second})+'\n');
  }
  const next=await recovery.register(f.input(second,20));
  assert.equal(recovery.status(next.id)?.state,paired?'needs_choice':undefined);
  if(paired)assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  else recovery.assertUnbound(next);
});

test('Claude 无关的旧日志不可读也能凭已确认的续开记录接回原搭档',async t=>{
  const f=setup(t),recovery=f.recover(),old=f.store.register(f.input(first,10));
  f.store.pair(old.id,f.x.id);f.store.register(f.input(third,30));
  mkdirSync(f.files(third));
  writeFileSync(f.files(first),JSON.stringify({type:'continued-in',continuedInSessionId:second})+'\n');
  assert.equal((await recovery.register(f.input(second,20))).id,old.id);
});

test('Claude 旧日志不可读时核验有期限，不计作仍在扫描',async t=>{
  const f=setup(t),recovery=f.recover();
  f.store.register(f.input(first,10));
  mkdirSync(f.files(first));
  const next=await recovery.register(f.input(second,20)),proof=recovery.status(next.id);
  assert.equal(proof?.state,'verifying');
  t.mock.timers.enable({apis:['Date'],now:proof!.proofDeadline!+1});
  assert.equal(recovery.status(next.id)?.state,'needs_choice');
});

test('Claude 从其他 home 的同名日志分叉时保留原成员并阻止自动配对',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const foreign=path.join(temporary(t),first+'.jsonl');
  writeFileSync(f.files(first),JSON.stringify({type:'user',sessionId:first})+'\n','utf8');
  writeFileSync(foreign,JSON.stringify({type:'user',sessionId:first})+'\n','utf8');
  f.argv.set(second,forkArgs(foreign,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  assert.notEqual(next.id,old.id);
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

test('Claude 自有后台的新会话被识别为后继，原启动预约不会跨会话转交',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  f.store.updatePeer(old.id,{owner:'nxbridge'});
  f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  assert.notEqual(next.id,old.id);assert.equal(next.parentId,first);
  assert.equal(f.store.peer(old.id).owner,'nxbridge');
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
  const draft=recovery.hold({actor:actor(f.store,next.id),message:'等待选择已有的搭档'},DEFAULT_CONFIG) as {reason:string};
  assert.equal(draft.reason,'lineage_choice');assert.equal(f.codex.created.length,0);
});

test('Claude 多代续接保留房间及草稿，只有一个后继存活才发送',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),room=f.store.rooms.create([old.id,f.x.id,f.store.placeholder('agy',old.cwd).id]);
  f.broker.enableRooms();
  const originalMembership=f.store.cooperationFor(old.id)?.membershipId;
  f.argv.set(second,forkArgs(first,second));f.argv.set(third,forkArgs(second,third));
  const recovery=f.recover();f.states.set(10,'alive');
  const middle=await recovery.register(f.input(second,20));assert.notEqual(middle.id,old.id);
  const next=await recovery.register(f.input(third,30));assert.notEqual(next.id,old.id);
  const held=recovery.hold({actor:actor(f.store,next.id),message:'续接后只发送到原房间'},DEFAULT_CONFIG) as any;
  assert.equal(held.status,'selection_required');
  assert.equal(recovery.status(next.id)?.state,'needs_choice');
  assert.throws(()=>recovery.assertUnbound(next),{code:'lineage_choice'});
  f.states.set(10,'dead');t.mock.timers.tick(5000);
  await recovery.retry(()=>assert.fail('两个后继窗口仍存活'));
  assert.equal(recovery.status(next.id)?.state,'needs_choice');
  f.states.set(20,'dead');t.mock.timers.tick(5000);
  let sends=0;
  const send=(message:any)=>{
    sends++;
    assert.equal(f.store.resolve(message.actor)?.id,old.id);
    assert.equal(f.store.cooperationFor(old.id)?.membershipId,originalMembership);
    return (f.broker as unknown as {acceptRecoveredDraft(input:typeof message):unknown}).acceptRecoveredDraft(message);
  };
  const restarted=f.recover();await restarted.retry(send);await restarted.retry(send);
  assert.equal(sends,1);assert.equal(f.store.peer(old.id).sessionId,third);
  assert.equal(f.store.cooperationFor(old.id)?.id,room.id);
  assert.equal(restarted.status(old.id),undefined);
  assert.equal(f.codex.created.length,0);assert.equal(f.store.getPeer(next.id),undefined);
  const messages=f.store.rooms.history(room.id);
  assert.equal(messages.filter(message=>message.body==='续接后只发送到原房间').length,1);
});

test('旧版本错误配对保留现有消息并给出同一个明确替换命令',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),live=f.store.register(f.input(second,20));
  const original=f.store.pair(old.id,f.x.id),blank=f.store.placeholder('codex',old.cwd),later=f.store.pair(live.id,blank.id);
  const draft=f.store.accept(later,live,'后建配对中的消息','later-message');
  f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover();assert.equal((await recovery.register(f.input(second,20))).id,live.id);
  const command='nxbridge pair --claude '+live.id+' --codex '+f.x.id+' --replace',expected={repair_command:command,
    previous_member:old.id,current_member:live.id,original_partner:f.x.id};
  for(const id of [old.id,live.id,f.x.id]){
    assert.deepEqual(recovery.continuationRepair(id),expected);
    assert.throws(()=>recovery.assertNoContinuationConflict(id),{code:'continuation_pair_conflict',...expected});
  }
  assert.equal(f.store.pairFor(live.id)?.id,later.id);
  assert.equal(f.store.pairFor(old.id)?.id,original.id);
  assert.equal(f.store.message(draft.id).body,'后建配对中的消息');
  f.store.pair(live.id,f.x.id,true);
  assert.equal(recovery.continuationRepair(live.id),undefined);
  assert.equal(f.store.pairById(later.id)?.archived,true);
  assert.ok(f.store.getPeer(blank.id));assert.equal(f.store.message(draft.id).pairId,later.id);
});

test('磁盘父链尚未读完时保存的草稿只在已核验续接后恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const lineage=new ClaudeLineage(async()=>['claude']);let pending=true;
  t.mock.method(lineage,'observe',async()=>pending?{parents:[],pending:true}:{parents:[first]});
  const recovery=new WindowRecovery(f.store,async identities=>identities.map(({pid})=>f.states.get(pid)??'unknown'),
    undefined,undefined,undefined,lineage);
  const successor=await recovery.register(f.input(second,20));
  const receipt=recovery.hold({actor:actor(f.store,successor.id),message:'核验完才发给原搭档'},DEFAULT_CONFIG) as {status:string};
  assert.equal(receipt.status,'lineage_held');
  pending=false;t.mock.timers.tick(5000);
  const send=(input:Parameters<WindowRecovery['hold']>[0])=>f.broker.send(input,false);
  await recovery.retry(send);await recovery.retry(send);
  assert.equal(f.store.messages().length,1);
  assert.equal(f.store.messages()[0]?.pairId,pair.id);
});

test('同一房间内重新加入的成员资格不能发送旧资格的草稿',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),old=f.store.register(f.input(first,10)),room=f.store.rooms.create([old.id,f.x.id,f.store.placeholder('agy',old.cwd).id]);
  const membership=f.store.cooperationFor(old.id)?.membershipId;
  f.states.set(10,'alive');f.argv.set(second,forkArgs(first,second));
  const recovery=f.recover(),next=await recovery.register(f.input(second,20));
  recovery.hold({actor:actor(f.store,next.id),message:'旧资格授权的草稿'},DEFAULT_CONFIG);
  f.store.rooms.leave(room.id,old.id);
  f.store.rooms.join(room.id,old.id);
  assert.notEqual(f.store.cooperationFor(old.id)?.membershipId,membership);
  f.states.set(10,'dead');t.mock.timers.tick(5000);
  await recovery.retry(()=>assert.fail('成员资格发生变化'));
  assert.equal(f.store.peer(old.id).sessionId,second);
  assert.equal(f.store.rooms.history(room.id).length,0);
});

function codexFork(f:ReturnType<typeof setup>){
  const input=f.input(second,20,'codex'),folder=path.join(f.home,'sessions');
  mkdirSync(folder);
  const file=path.join(folder,'rollout-example-'+second+'.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:second,forked_from_id:first}})+'\n','utf8');
  input.endpoint.nativeSession={transcriptPath:file};
  return input;
}

for(const link of ['根会话','已分叉','多条父链'])test('已组队的同一 Codex 窗口并发更新目录不会丢弃工具回调或回写旧目录：'+link,async t=>{
  const f=setup(t),input=codexFork(f);
  const old=f.store.register(f.input(first,10,'codex')),current=f.store.register(input);
  const pair=f.store.pair(f.c.id,current.id),binding=f.store.bindings.current(current.id)!;
  f.store.pair(f.store.register(f.input(third,30)).id,old.id);
  if(link!=='根会话'){
    const parents=link==='已分叉'?[first]:[first,third];
    f.store.setSetting('nativeContinuation:'+current.id,{sessionId:second,home:normalizedHome(binding.configHome),parents});
    if(link==='已分叉')f.store.updatePeer(current.id,{kind:'fork',parentId:first});
  }
  const recovery=f.recover(),next=path.join(f.home,'projects');
  const earlier=recovery.register({...input,name:'旧回调',boundaryStartedAt:Date.now()});
  assert.equal(f.store.peer(current.id).name,input.name,'读取原生父链时登记仍未提交');
  const updated=f.store.register({...input,kind:link==='已分叉'?'fork':'root',name:'新回调',cwd:next,permission:'bypass'});

  const saved=f.store.peer(current.id);
  assert.equal(updated.id,current.id);
  assert.deepEqual(saved,JSON.parse(JSON.stringify(updated)));
  assert.deepEqual([saved.cwd,saved.name,saved.permission,saved.activityAt],[next,'新回调','bypass',updated.activityAt]);
  assert.deepEqual(await earlier,saved);
  assert.deepEqual(f.store.peer(current.id),saved);
  assert.equal(f.store.bindings.current(current.id)?.epoch,binding.epoch);
  assert.equal(f.store.cooperationFor(current.id)?.id,pair.id);
  assert.equal(f.store.setting<Record<string,unknown>>('windowRecoveryPending')?.[current.id],undefined);
});

for(const stage of ['归属核验','MCP 预检'])test('Codex 同窗目录在'+stage+'期间更新时保留较新的登记',async t=>{
  const f=setup(t),input=f.input(second,20,'codex');
  const current=f.store.register(input);f.store.pair(f.c.id,current.id);
  const recovery=new WindowRecovery(f.store,undefined,undefined,undefined,async()=>undefined);
  const key='20:generation-20:'+second;
  const earlier=stage==='归属核验'?recovery.register(input):f.broker.dispatch('mcp.register',{...input,context_key:key});
  const updated=f.store.register({...input,cwd:path.join(f.home,'projects'),name:'新回调'});
  const result=await earlier as {id:string;binding?:Actor['binding']};
  assert.equal(result.id,current.id);
  if(stage==='MCP 预检'){
    assert.deepEqual(result.binding,actor(f.store,current.id).binding);
    await f.broker.dispatch('hook',{session_id:second,hook_event_name:'PostToolUse',context_key:key,
      actor:{host:'codex',sessionId:second,callId:'tool',binding:result.binding}});
    assert.equal(f.store.setting<{peerId:string}>('lastHook')?.peerId,current.id);
  }
  assert.equal(f.store.peer(current.id).cwd,updated.cwd);
  assert.equal(f.store.peer(current.id).name,updated.name);
});

test('晚到的旧回调继续执行，不能回写名称、目录或权限',async t=>{
  const f=setup(t),input=f.input(second,20,'codex'),at=Date.now()-1000;
  const current=f.store.register({...input,boundaryStartedAt:at}),key='20:generation-20:'+second;
  f.store.pair(f.c.id,current.id);
  const updated=f.store.register({...input,cwd:path.join(f.home,'projects'),permission:'bypass',name:'当前窗口',boundaryStartedAt:at+200});
  const result=await f.broker.dispatch('mcp.register',{...input,context_key:key,permission:'prompting',boundaryStartedAt:at+100}) as Actor;
  assert.deepEqual(result.binding,actor(f.store,current.id).binding);
  await f.broker.dispatch('hook',{session_id:second,hook_event_name:'PostToolUse',context_key:key,permission_mode:'default',
    nxbridge_rule_output_started_at:at+100,actor:{host:'codex',sessionId:second,callId:'late',binding:result.binding}});
  assert.equal(f.store.setting<{peerId:string}>('lastHook')?.peerId,current.id);
  const peer=f.store.peer(current.id);
  assert.deepEqual([peer.cwd,peer.name,peer.permission],[updated.cwd,updated.name,updated.permission]);
  const newest=f.store.register({...input,boundaryStartedAt:at+300});
  assert.equal(newest.cwd,input.cwd);
});

for(const change of ['切换会话','更换搭档','改变归属','开始切换','待核验','显式分叉','旧租约'])test('Codex 目录并发更新不能绕过上下文检查：'+change,async t=>{
  const f=setup(t),input=codexFork(f),current=f.store.register(input);
  const binding=f.store.bindings.current(current.id)!;
  f.store.pair(f.c.id,current.id);
  f.store.register(f.input(first,10,'codex'));
  const earlier=f.recover().register({...input,contextReason:change==='显式分叉'?'fork':'unknown',
    expectedBinding:change==='旧租约'?{key:binding.key,epoch:'expired'}:undefined});
  const next=path.join(f.home,'projects');
  f.store.register({...input,cwd:next,sessionId:change==='切换会话'?third:second});
  if(change==='更换搭档')f.store.pair(f.store.register(f.input(third,30)).id,current.id,true);
  if(change==='改变归属')f.store.updatePeer(current.id,{owner:'nxbridge'});
  if(change==='开始切换')f.store.bindings.save({...binding,transitioning:true});
  if(change==='待核验')f.store.setSetting('windowRecoveryPending',{[current.id]:{peerId:current.id,input,state:'unverified',nextAt:0,deadline:Date.now()+5000}});
  await assert.rejects(earlier,{code:'context_changed'});
  assert.equal(f.store.peer(current.id).cwd,next);
  assert.equal(f.store.peer(current.id).sessionId,change==='切换会话'?third:second);
});

for(const reason of ['后来出现同目录成员','显式分叉','已有父链'])test('已组队 Codex 窗口继续核验原生分叉：'+reason,async t=>{
  const f=setup(t),input=codexFork(f),current=f.store.register(input),pair=f.store.pair(f.c.id,current.id);
  const home=normalizedHome(f.home);
  if(reason==='后来出现同目录成员')f.store.register(f.input(first,10,'codex'));
  if(reason==='已有父链')f.store.setSetting('nativeContinuation:'+current.id,{sessionId:second,home,parents:[third]});
  const peer=await f.recover().register({...input,contextReason:reason==='显式分叉'?'fork':'unknown'});
  assert.equal(peer.id,current.id);
  assert.equal(f.store.cooperationFor(peer.id)?.id,pair.id);
  assert.deepEqual(f.store.setting('nativeContinuation:'+peer.id),{sessionId:second,home,parents:reason==='已有父链'?[third,first]:[first]});
  assert.equal(f.store.bindings.current(peer.id)!.configHome,f.home,'沿袭索引按物理目录比较，启动仍保留原目录拼写');
  if(reason!=='已有父链'){assert.equal(peer.kind,'fork');assert.equal(peer.parentId,first);}
});

test('升级后从同目录的链接接续旧 Codex 父链，重新启动时保留窗口传入的登录路径',async t=>{
  const f=setup(t),input=codexFork(f),home=normalizedHome(f.home),alias=path.join(temporary(t),'原登录');
  symlinkSync(f.home,alias,process.platform==='win32'?'junction':'dir');

  const old=f.store.register({...input,endpoint:{...input.endpoint,configHome:home}});
  f.store.pair(f.c.id,old.id);
  f.store.setSetting('nativeContinuation:'+old.id,{sessionId:second,home,parents:[third]});
  const peer=await f.recover().register({...input,endpoint:{...input.endpoint,configHome:alias,configHomeExplicit:true}});
  assert.equal(peer.id,old.id);
  assert.deepEqual(f.store.setting('nativeContinuation:'+peer.id),{sessionId:second,home,parents:[third,first]});
  const {configHome,configHomeExplicit}=f.store.bindings.current(peer.id)!;
  const launch=selectHostLaunch('codex',{...DEFAULT_CONFIG,codexBinary:process.execPath},
    {home:f.home,baseline:{PATH:''},sessionId:second,configHome,configHomeExplicit});
  assert.equal(launch.env.CODEX_HOME,alias);
});

test('非 daemon Codex 只使用当前 rollout 根元数据的 forked_from_id',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10,'codex')),pair=f.store.pair(f.c.id,old.id);
  const folder=path.join(f.home,'sessions');mkdirSync(folder);
  const file=path.join(folder,'rollout-example-'+second+'.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:second,forked_from_id:first}})+'\n'+
    JSON.stringify({type:'session_meta',payload:{id:first,forked_from_id:third}})+'\n','utf8');
  const input=f.input(second,20,'codex');input.endpoint.nativeSession={transcriptPath:file};
  const next=await f.recover().register(input);
  assert.equal(next.id,old.id);assert.equal(next.parentId,first);
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
});

test('Claude 同 ID 恢复可识别已结束绑定，命令解析忽略提示正文',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id);
  const binding=f.store.bindings.current(old.id)!;
  f.store.bindings.save({...binding,active:false});f.store.deactivate(old.id);
  assert.equal((await f.recover().register(f.input(first,20))).id,old.id);
  assert.equal(f.store.cooperationFor(old.id)?.id,pair.id);
  assert.equal(claudeForkParent(['claude','--',...forkArgs(first,second)],second),undefined);
  assert.equal(claudeForkParent(forkArgs(first,second),third),undefined);
  assert.equal(claudeForkParent(['claude','--fork-session','--resume',first],second),undefined);
});

test('已核验续接保留协作状态文件及待答问题并隔离旧租约',async t=>{
  const f=setup(t),old=f.store.register(f.input(first,10)),pair=f.store.pair(old.id,f.x.id),bound=actor(f.store,old.id);
  const questions=(f.broker as unknown as {questions:import('../integration/mcp/questions.js').Questions}).questions;
  const recovery=(f.broker as unknown as {recovery:import('../broker/recovery/recovery.js').Recovery}).recovery;
  const checkpoint=path.resolve(f.home,'state.md');
  recovery.checkpoint(bound,{action:'set',path:checkpoint});
  const question=questions.create(pair,old,bound,{questions:[{question:'使用哪个选项？',header:'选项',multiSelect:false,
    options:[{label:'甲',description:'选项甲'},{label:'乙',description:'选项乙'}]}]});
  const pending=f.store.questions(true)[0]!,binding=f.store.bindings.current(old.id)!;
  f.store.endBoundContext(binding,'unknown',Date.now(),{preserveQuestions:true});
  assert.equal(f.store.questions(true)[0]?.id,pending.id);
  f.argv.set(second,forkArgs(first,second));
  const continued=new Set<string>(),broker=f.broker as unknown as {startupContinuingQuestions?:Set<string>};
  broker.startupContinuingQuestions=continued;
  try{await f.recover().register(f.input(second,20));}
  finally{broker.startupContinuingQuestions=undefined;}
  questions.recoverAfterStart(continued);
  const now=actor(f.store,old.id),after=f.store.questions(true)[0]!;
  assert.equal(after.id,question.request_id);assert.equal(after.originEpoch,now.binding?.epoch);
  assert.equal(after.expiresAt,pending.expiresAt);assert.equal(recovery.checkpoint(now,{action:'get'}).path,checkpoint);
  assert.throws(()=>recovery.checkpoint(bound,{action:'get'}),{code:'stale_context'});
});
