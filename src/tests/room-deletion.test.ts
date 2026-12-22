import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {copyFileSync,mkdirSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {constants,zstdCompressSync} from 'node:zlib';
import {roomDeletionFixture} from './support/room-deletion-fixture.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {DeletionCandidate,matchesDeletionLaunch} from '../broker/rooms/deleted-session-native.js';
import {deletionCustody,deletionKey,deletionStage,roomDeletionHeld,type RoomDeletion} from '../broker/rooms/deleted-session-state.js';
import {managedMarker} from '../install/installation.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {atomicJson} from '../shared/files.js';
import type {Adapters} from '../broker/coordinator.js';
import {projectStatus} from '../broker/health/status-projection.js';

test('仅有找不到历史的线索时不建空白会话，五分钟后说明自动核对且不泄漏路径和会话号',async t=>{
  t.mock.timers.enable({apis:['Date'],now:300_000});
  const f=roomDeletionFixture(t);
  f.holder('dead');f.investigate();await f.tick();
  const member={...f.peer(),member_id:f.old.id,address:f.old.id,enabled:true,
    launchFailure:{at:Date.now(),code:'rollout_not_found',message:'未找到原生记录'}};
  const project=()=>projectStatus({members:[member],room:f.room,replacements:f.service.status(f.room.id)}).problems;
  assert.deepEqual(project(),[]);
  t.mock.timers.tick(300_000);await f.tick();
  const rows=project();
  assert.equal(rows.length,1);
  assert.equal(rows[0]?.owner,'auto');
  assert.ok(rows[0]?.zh.includes(f.old.name));
  assert.ok(!rows[0]?.zh.includes(f.old.sessionId!));
  assert.match(rows[0]!.zh,/继续核对/);
  assert.doesNotMatch(rows[0]!.zh,/room leave/);
  assert.deepEqual(f.launches,[]);
  f.observe();
  assert.equal(f.service.held(f.old.id),false);
});

test('旧房间成员没有落盘凭据时，原路径找回同一 Claude 会话即可解除等待，无需先重新登记',async t=>{
  t.mock.timers.enable({apis:['Date'],now:300_000});
  const f=roomDeletionFixture(t,'claude'),id=f.old.id;
  f.store.deactivate(id);f.store.updatePeer(id,{state:'offline'});
  f.holder('dead');f.investigate();await f.tick();
  assert.ok(f.service.held(id));

  f.restoreFile('another-session');t.mock.timers.tick(600_000);await f.tick();
  assert.ok(f.service.held(id),'同名文件属于其他会话时仍须等待');
  f.restoreFile();t.mock.timers.tick(600_000);await f.tick();
  assert.equal(f.service.held(id),false);
  assert.equal(f.store.cooperationFor(id)?.id,f.room.id);
  assert.deepEqual(f.launches,[]);
});

for(const host of ['claude','codex'] as const)test(host+' 旧端点没有历史路径时只认原配置里唯一的根会话，查找命中不授予删除资格',async t=>{
  t.mock.timers.enable({apis:['Date'],now:300_000});
  const f=roomDeletionFixture(t,host),{store,old}=f,file=f.endpoint().nativeSession!.transcriptPath!;
  store.setSetting('managedLaunchProof:'+old.id,{sessionId:old.sessionId,configHome:f.home});
  store.saveEndpoint({...f.endpoint(),nativeSession:undefined,configHome:undefined});
  f.holder('dead');f.investigate();f.restoreFile();
  const other=path.join(path.dirname(file),'..','other',path.basename(file));
  mkdirSync(path.dirname(other));copyFileSync(file,other);
  await f.tick();assert.ok(f.service.held(old.id),'不能任选一个副本');
  unlinkSync(other);t.mock.timers.tick(30_000);
  await f.tick();assert.equal(f.op(),undefined);
  f.holder('alive');await f.tick();assert.equal(f.op(),undefined,'旧错误不能重新拦截已恢复的投递');
  assert.equal(store.setting('sessionHistory:'+old.id),undefined);
  f.ports.blocked=()=>true;unlinkSync(file);await f.tick();
  assert.equal(f.op(),undefined,'原生接回尚未结束时不要根据旧错误重开调查');
  f.ports.blocked=()=>false;f.holder('dead');await f.tick();t.mock.timers.tick(600_000);await f.tick();
  assert.equal(f.op()?.phase,'pending');
  assert.deepEqual(f.launches,[]);
});

for(const host of ['claude','codex'] as const)test(host+' 旧路径消失后只认原配置的唯一迁移记录，原路径重现使缓存失效',async t=>{
  t.mock.timers.enable({apis:['Date'],now:300_000});
  const f=roomDeletionFixture(t,host),file=f.endpoint().nativeSession!.transcriptPath!;
  f.holder('dead');f.investigate();f.restoreFile();
  const directory=host==='codex'?path.join(f.home,'archived_sessions'):path.join(f.home,'projects','moved');
  const moved=path.join(directory,path.basename(file)),duplicate=path.join(path.dirname(file),'..','other',path.basename(file));
  mkdirSync(directory);renameSync(file,moved);
  mkdirSync(path.dirname(duplicate));copyFileSync(moved,duplicate);
  await f.tick();assert.ok(f.service.held(f.old.id),'迁移后的副本仍须唯一');
  unlinkSync(duplicate);t.mock.timers.tick(30_000);
  await f.service.sweep(async()=>assert.fail('未登记历史'),{claim(bytes){f.restoreFile('different');return bytes;}});
  assert.ok(f.service.held(f.old.id),'核验期间旧路径重现，不能提交迁移样本');
  unlinkSync(file);
  await f.tick();assert.equal(f.op(),undefined);
  assert.equal(f.store.setting('sessionHistory:'+f.old.id),undefined);
  f.restoreFile('different');await f.tick();
  assert.ok(f.service.held(f.old.id),'旧路径重新出现时不能继续采用迁移样本');
  assert.deepEqual(f.launches,[]);
});

test('消失的登记路径不在原历史库时不能凭同名会话解除调查',async t=>{
  for(const host of ['claude','codex'] as const){
    const f=roomDeletionFixture(t,host),endpoint=f.endpoint();
    const transcriptPath=path.join(f.home,'foreign','room',path.basename(endpoint.nativeSession!.transcriptPath!));
    f.store.saveEndpoint({...endpoint,nativeSession:{transcriptPath}});
    f.holder('dead');f.investigate();f.restoreFile();await f.tick();
    assert.ok(f.service.held(f.old.id));
    assert.deepEqual(f.launches,[]);
  }
});

test('查找期间的原生删除、持有者复活、路由变更和文件撤回使本次候选失效',async t=>{
  for(const change of ['deleted','alive','route','file']){
    const f=roomDeletionFixture(t);
    f.holder('dead');f.investigate();f.restoreFile();
    const op=f.op();
    let read=false;
    await f.service.sweep(async()=>assert.fail('没有登记删除凭据'),{claim(bytes){
      read=true;
      if(change==='deleted')f.deleted();
      else if(change==='alive')f.holder('alive');
      else if(change==='route')f.store.saveEndpoint({...f.endpoint(),address:'unix://new-route'});
      else f.restoreFile('new-owner');
      return bytes;
    }});
    assert.ok(read);
    assert.deepEqual(f.op(),op,change);
    assert.deepEqual(f.launches,[]);
    if(change==='deleted'){
      unlinkSync(f.endpoint().nativeSession!.transcriptPath!);
      await f.tick();f.restart();f.holder('dead');f.restoreFile();await f.tick();
      assert.equal(f.op()?.phase,'unknown');
      assert.equal(f.launches.length,1);
    }
  }
});

for(const host of ['claude','codex'] as const)test(host+' 旧历史的身份跨巡检读取，每轮只领取可用额度',async t=>{
  const f=roomDeletionFixture(t,host),id=f.old.sessionId,padding='x'.repeat(96*1024);
  const record=host==='codex'?{type:'session_meta',payload:{padding,id}}:{type:'user',padding,sessionId:id};
  writeFileSync(f.endpoint().nativeSession!.transcriptPath!,JSON.stringify(record)+'\n','utf8');
  f.holder('dead');f.investigate();
  const tick=()=>{
    let remaining=64*1024;
    return f.service.sweep(async()=>assert.fail('未登记历史'),{claim(bytes){
      if(bytes>remaining)return 0;
      remaining-=bytes;return bytes;
    }});
  };
  await tick();assert.equal(f.op()?.phase,'pending');
  await tick();assert.equal(f.op(),undefined);
});

test('冷存档必须在巡检额度内完整核验，暂缓读取不会解除调查',async t=>{
  const f=roomDeletionFixture(t),file=f.endpoint().nativeSession!.transcriptPath!;
  f.holder('dead');f.investigate();f.restoreFile();
  writeFileSync(file+'.zst',zstdCompressSync(readFileSync(file)));unlinkSync(file);
  await f.service.sweep(async()=>assert.fail('未登记历史'),{claim:()=>0});
  assert.equal(f.op()?.phase,'pending');
  await f.tick();assert.equal(f.op(),undefined);
  assert.deepEqual(f.launches,[]);
});

test('大冷存档按块跨轮核验，坏校验尾和换代都不能沿用已读首行',async t=>{
  t.mock.timers.enable({apis:['Date'],now:300_000});
  const f=roomDeletionFixture(t),file=f.endpoint().nativeSession!.transcriptPath!,archive=file+'.zst';
  f.holder('dead');f.investigate();f.restoreFile();
  const row=JSON.stringify({type:'response_item',payload:{text:randomBytes(2304*1024).toString('base64')}});
  const data=zstdCompressSync(readFileSync(file,'utf8')+row+'\n',{params:{[constants.ZSTD_c_checksumFlag]:1}});
  const budget=2*1024*1024;
  assert.ok(data.length>budget);
  const damaged=Buffer.from(data);damaged[damaged.length-1]=damaged.at(-1)!^1;
  unlinkSync(file);writeFileSync(archive,damaged);
  const tick=async()=>{
    let claimed=0;
    await f.service.sweep(async()=>assert.fail('未登记历史'),{claim(bytes){
      if(bytes>64*1024)return 0;
      claimed+=bytes;return bytes;
    }});
    assert.ok(claimed>0&&claimed<=budget);
  };
  await tick();assert.ok(f.service.held(f.old.id));
  await tick();assert.ok(f.service.held(f.old.id),'尾部校验失败');
  t.mock.timers.tick(600_000);writeFileSync(archive,data);
  await tick();assert.ok(f.service.held(f.old.id));
  renameSync(archive,archive+'.old');writeFileSync(archive,data);
  await tick();assert.ok(f.service.held(f.old.id),'新文件必须从头核验');
  await tick();assert.equal(f.op(),undefined);
  assert.equal(f.store.setting('sessionHistory:'+f.old.id),undefined);
  assert.deepEqual(f.launches,[]);
});

test('创建提交前后资格与路由失效均撤销换人，晚到登记只回收原候选',async t=>{
  for(const change of ['session','route','leave','archive','owner','rejoin']){
    const f=roomDeletionFixture(t),{store,old,room}=f;
    f.deleted();f.holder('dead');await f.tick();f.registration();
    f.ports.verify=async()=>{
      if(change==='session'){
        store.updatePeer(old.id,{sessionId:'another'});
        store.updatePeer(old.id,{sessionId:old.sessionId});
      }else if(change==='owner')store.updatePeer(old.id,{owner:'user'});
      else if(change==='route')store.saveEndpoint({...f.endpoint(),address:'unix://changed'});
      else if(change==='archive')store.rooms.archive(room.id);
      else{
        f.leave();if(change==='rejoin')store.rooms.join(room.id,old.id);
      }
      return'verified';
    };
    f.verdict('verified');
    await f.tick();await f.tick();
    assert.equal(store.rooms.roomFor(f.target()),undefined,change);
    assert.equal(deletionCustody(store,f.target())?.session,store.peer(f.target()).sessionId,change);
    assert.deepEqual(f.launches,[f.target()],change);
    assert.deepEqual(f.notices,[],change);
  }
});

test('持有者重新出现和待办追加均阻止提交，明确未启动才允许再尝试一次',async t=>{
  const f=roomDeletionFixture(t);
  f.holder('dead');f.deleted();
  let prepared=0;
  f.ports.prepare=async(_peer,options)=>{
    prepared++;
    if(prepared===1)f.holder('alive');
    else f.occupied(true);
    await options.beforeSubmit();options.beforeCreate({runtimeId:'attempt'});
    assert.fail('原来的提交许可应该已经失效');
  };
  await f.tick();
  f.holder('dead');await f.tick();
  f.occupied(false);await f.tick();
  assert.equal(prepared,2);
  assert.equal(f.op()?.phase,'failed');
  assert.match(f.service.status(f.room.id)[0]!.zh,/nxbridge room leave/);
  assert.equal(f.launches.length,0);
});

test('原生回执丢失时重启保留同一候选，已证实未生效的提交才能消耗第二次额度',async t=>{
  const f=roomDeletionFixture(t);
  f.holder('dead');await f.missing();await f.tick();
  const first=f.target();
  assert.throws(()=>f.store.rooms.join(f.room.id,first),{code:'peer_releasing'});
  f.restart();await f.inspectLoss();await f.tick();
  assert.equal(f.launches.length,1);
  assert.equal(f.op()?.phase,'unknown');
  f.ports.reconcile=async(peer,authorize)=>{authorize();f.store.updatePeer(peer.id,{state:'offline'});};
  await f.tick();await f.tick();
  assert.equal(f.launches.length,2);assert.notEqual(f.target(),first);
  f.registration(first);assert.equal(f.op()?.phase,'launching');
  await f.tick();await f.tick();
  assert.equal(f.op()?.phase,'failed');
  assert.equal(f.launches.length,2);
});

test('候选核验让出执行权期间既有消息、子任务和待答问题分别阻止提交',async t=>{
  const f=roomDeletionFixture(t),{old,sender,room,store}=f;
  f.holder('dead');f.deleted();await f.tick();f.registration();f.verdict('verified');
  const outgoing=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:old.id,callId:'request',
    body:'原会话留下的消息',addressees:[{peerId:sender.id,replyRequired:false}]});
  const copy={messageId:outgoing.message.id,membershipId:store.rooms.membership(room.id,sender.id)!.id};
  store.rooms.transition(copy,'unknown');
  await f.tick();
  assert.equal(store.rooms.roomFor(old.id)?.id,room.id);
  store.rooms.transition(copy,'contextObserved');
  const child=store.register(registration('codex','child',{state:'busy',kind:'subagent',parentId:old.sessionId!}));
  await f.tick();assert.equal(f.op()?.phase,'binding');
  store.updatePeer(child.id,{state:'offline'});
  const verify=f.ports.verify;
  f.ports.verify=async()=>{f.occupied(true);return'verified';};
  await f.tick();assert.equal(f.op()?.phase,'binding');
  f.ports.verify=verify;f.occupied(false);await f.tick();
  assert.equal(store.rooms.roomFor(f.target())?.id,room.id);
  assert.equal(store.rooms.delivery(copy)?.state,'contextObserved');
});

test('房间 Claude 原生候选须持有同一启动预约、权限、模型、空闲收件箱和无人接管证明',async t=>{
  const f=roomDeletionFixture(t,'claude'),{home,store}=f;
  const reservation='new';
  const prepare=f.ports.prepare;
  f.ports.prepare=async(p,o)=>{
    store.setSetting('ownedClaudePolicy:'+p.id,{reservation,sessionId:null,inboundAccept:true});
    return prepare(p,o);
  };
  f.holder('dead');await f.missing();await f.tick();
  const id=f.target(),session='new-session',pid=process.pid;
  const input=registration('claude',session,{cwd:home,model:f.old.model,effort:f.old.effort,state:'ready'});
  Object.assign(input.endpoint,{pid,configHome:home,roomCapability:1,nativeSession:{interactive:true,userSurface:'composer'},
    nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:1},nativeInbound:{policy:'accept',source:'flag',observedAt:1},
    nativeBackground:{tasks:0,crons:0,observedAt:1},nativeHealth:{turnId:'t',state:'ready',tools:[],lastEventAt:1,lastProgressAt:1},
    nativeProfile:{model:f.old.model,effective:{model:f.old.model,effort:f.old.effort},observedAt:1}});
  saveNativeOwnership({version:1,home,configHome:home,peerId:id,phase:'bound',id,sessionId:session,handle:'new',
    native:{pid,startedAt:'test'},createdAt:Date.now(),submission:{stage:'submitted',attempt:1,reservation,cwd:home}});
  mkdirSync(path.join(home,'sessions'));
  const watch=(unwatched:boolean)=>atomicJson(path.join(home,'sessions',pid+'.json'),{pid,sessionId:session,procStart:'test',kind:'bg',unwatched});
  watch(false);
  store.setSetting('ownedClaudePolicy:'+id,{reservation,creationRuntimeId:id,sessionId:session,inboundAccept:true,verified:true});
  const next=store.adopt(id,input);
  f.service.observe(next,store.endpoint(id)!);
  const stage=deletionStage(store,id)!;
  const adapters={claude:{list:async()=>[{kind:'background',id:'new',sessionId:session,pid,status:'idle'}]}} as unknown as Adapters;
  const candidate=new DeletionCandidate(store,home,adapters,()=>({verifyOwnedClaudeLaunch:async()=>{},ownedClaudeLaunchReady:()=>true}));
  f.ports.verify=(...args)=>candidate.verify(...args);
  f.ports.valid=s=>candidate.valid(s);
  assert.equal(matchesDeletionLaunch(store,home,stage),true);
  assert.equal(matchesDeletionLaunch(store,home,{...stage,runtimeId:'old'}),false);
  await f.tick();assert.equal(f.op()?.phase,'binding');
  watch(true);
  assert.equal(await candidate.verify({...stage,profile:{model:'different'}},()=>{}),'invalid');
  const verify=f.ports.verify;
  f.ports.verify=async(...args)=>{
    const result=await verify(...args);
    watch(false);
    return result;
  };
  await f.tick();
  assert.equal(f.op()?.phase,'binding');
  assert.deepEqual(f.notices,[]);
  f.ports.verify=verify;
  watch(true);
  await f.tick();
  assert.deepEqual(f.notices,['reset']);
  assert.equal(store.rooms.roomFor(id)?.id,f.room.id);
});

test('房间 Codex 只采用本次专属且已登记、已订阅的空闲原生线程',async t=>{
  const f=roomDeletionFixture(t),{home,store}=f;
  f.holder('dead');f.deleted();await f.tick();
  const id=f.target(),session='new-session';
  const input=registration('codex',session,{cwd:home,model:f.old.model,effort:f.old.effort,state:'ready'});
  Object.assign(input.endpoint,{runtimeId:id,configHome:home});
  const next=store.adopt(id,input);
  saveManagedRuntime(home,{id,kind:'owned',owner:managedMarker(home),peerId:id,sessionId:session,dedicated:true,
    state:'ready',endpoint:input.endpoint.address,pid:process.pid,procStart:'test',configHome:home,createdAt:1});
  f.service.observe(next,store.endpoint(id)!);
  const stage=deletionStage(store,id)!;
  let idle=false;
  const adapters={codex:{hasSubscription:()=>true,queueWakeReady:async()=>idle}} as unknown as Adapters;
  const candidate=new DeletionCandidate(store,home,adapters,()=>assert.fail(),async()=>'alive');
  f.ports.verify=(...args)=>candidate.verify(...args);
  f.ports.valid=s=>candidate.valid(s);
  assert.equal(matchesDeletionLaunch(store,home,stage),true);
  assert.equal(matchesDeletionLaunch(store,home,{...stage,runtimeId:'old'}),false);
  await f.tick();assert.equal(f.op()?.phase,'binding');
  idle=true;
  await f.tick();
  assert.deepEqual(f.notices,['reset']);
  assert.equal(store.rooms.roomFor(id)?.id,f.room.id);
});

test('Broker 收到线程删除时拦截普通房间启动和投递，不把旧运行时事件套给当前成员',async t=>{
  const {store,broker,c,x,codex}=fixture(t);
  broker.enableRooms();
  const room=store.rooms.create([c.id,x.id]);
  const ep=store.endpoint(x.id)!;
  store.saveEndpoint({...ep,runtimeId:'active'});
  const native=(runtimeId:string)=>codex.emit('native',{address:ep.address,message:{method:'thread/deleted',params:{threadId:x.sessionId}},
    runtime:{runtimeId,pid:ep.pid,procStart:ep.procStart}});
  native('earlier');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(roomDeletionHeld(store,x.id),false);
  native('active');await new Promise(resolve=>setImmediate(resolve));
  const op=store.setting<RoomDeletion>(deletionKey(x.id));
  assert.equal(op?.room,room.id);
  assert.equal(lifecycle(broker).roomLaunchHeld(x),true);
  assert.equal(lifecycle(broker).deliveryActivationHold(x.id),'session_history_pending');
  assert.equal(await lifecycle(broker).schedulePairedRecovery(x.id,true),false);
  assert.equal(codex.created.length,0);
  assert.equal(broker.deletedSessions.rooms?.status(room.id)[0]?.user,true);
});
