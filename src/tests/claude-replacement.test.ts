import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {custody,key,receipt,retirement,stageKey,type Replacement,type ReplacementRelease} from '../broker/profiles/claude-replacement-ledger.js';
import {partnerProfileAction} from '../broker/profiles/partner-profile.js';
import {setup} from './support/claude-replacement.js';

test('更换必须经过原生确认，拒绝后重复回调无效，提交结果未知时重启不重复创建',async t=>{
  assert.equal(partnerProfileAction.parse('replace'),'replace');
  const f=setup(t);
  assert.equal(f.request().status,'awaiting_user');
  assert.match(f.service.status(f.room.id)[0]!.zh,/确认/);
  assert.throws(f.request,{code:'replacement_pending'});
  f.settle(false);f.settle(true);await f.tick();
  assert.equal(f.store.peers().length,2);assert.deepEqual(f.service.status(f.room.id),[]);
  f.options.unknown=true;f.request();f.settle(true);await f.tick();await f.tick();
  assert.equal(f.launched.length,1);assert.deepEqual(f.retired,[]);
  assert.deepEqual(f.service.status(f.room.id),[]);
  assert.match(f.service.status(f.room.id,Date.now()+300_000)[0]!.zh,/不会重复启动/);
  assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
});

test('独立准备、旧后台空闲和回收回执三者分别核验，切换不借用原成员资格',async t=>{
  const f=setup(t);f.request();f.settle(true);await f.tick();
  const stage=f.launched[0]!;
  assert.ok(stage);assert.equal(f.store.rooms.roomFor(stage),undefined);
  assert.ok(!f.store.candidateWindows('claude',f.old.cwd).some(peer=>peer.id===stage));
  assert.throws(()=>f.store.rooms.join(f.room.id,stage),{code:'peer_releasing'});
  await f.tick();f.options.idle=false;await f.tick();
  assert.deepEqual(f.retired,[]);assert.deepEqual(f.service.status(f.room.id),[]);
  assert.match(f.service.status(f.room.id,Date.now()+301000)[0]!.zh,/已准备好/);
  f.options.idle=true;f.options.missing=true;await f.tick();
  assert.deepEqual(f.retired,[]);
  f.options.missing=false;f.session(process.pid+1,'new',false);await f.tick();
  assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
  f.session(process.pid+1,'new',true);await f.tick();
  assert.equal(f.store.rooms.roomFor(f.old.id),undefined);
  assert.equal(f.store.rooms.roomFor(stage)?.revision,f.room.revision+2);
  assert.deepEqual(f.retired,[f.old.id]);await f.tick();assert.deepEqual(f.notices,[]);
  const replaceAgain=()=>f.service.request(f.caller,f.store.peer(stage),{model:'another'},()=>({request_id:'next'}));
  assert.throws(replaceAgain,{code:'replacement_pending'});
  f.finish(f.old.id);await f.tick();await f.tick();
  assert.equal(f.notices.length,2);assert.match(f.notices[0]!,/starts with no prior context/);
  assert.equal(replaceAgain().status,'awaiting_user');
});

test('新会话继承原成员入站策略，支持仅回报权限决策，取消回收不误报已退出',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.caller.id,{permission:'bypass'});
  f.store.setSetting('ownedClaudePolicy:'+f.old.id,{sessionId:f.old.sessionId,inboundAccept:true});
  f.options.decisionOnly=true;f.request();f.settle(true);await f.tick();await f.tick();await f.tick();
  assert.deepEqual(f.retired,[f.old.id]);
  assert.equal(f.store.setting<{inboundAccept:boolean}>('ownedClaudePolicy:'+f.launched[0])?.inboundAccept,true);
  f.store.updatePeer(f.old.id,{owner:'user'});f.retiring.clear();await f.tick();
  assert.equal(f.store.setting('claudeReplacementRetire:'+f.old.id),undefined);
  assert.equal(f.store.setting('claudeReplacement:'+f.old.id),undefined);
  assert.deepEqual(f.notices,[]);
});

test('未绑定的预约不能代替新会话权限，取消回收后仍保留半小时失败状态',async t=>{
  const f=setup(t);f.request();f.settle(true);await f.tick();
  const stage=f.launched[0]!;
  f.store.setSetting('ownedClaudePolicy:'+stage,{sessionId:null,inboundAccept:false});
  await f.tick();assert.deepEqual(f.retired,[stage]);
  f.store.updatePeer(stage,{owner:'user'});f.retiring.clear();await f.tick();
  assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
  assert.equal(f.store.setting('claudeReplacementStage:'+stage),undefined);
  assert.match(f.service.status(f.room.id)[0]!.zh,/权限核验未通过/);
  assert.deepEqual(f.service.status(f.room.id,Date.now()+1800000),[]);
  assert.deepEqual(f.notices,[]);
});

test('队列未清时等待，到期仅回收新会话，收到退出凭据后才通知',async t=>{
  const f=setup(t);f.request();f.settle(true);await f.tick();await f.tick();
  f.store.rooms.accept({roomId:f.room.id,senderId:f.caller.id,callId:'task',body:'请答复',expectedRevision:f.room.revision,
    addressees:[{peerId:f.old.id,replyRequired:true}]});
  await f.tick();assert.deepEqual(f.retired,[]);
  const key='claudeReplacement:'+f.old.id;
  f.store.setSetting(key,{...f.store.setting<object>(key),readyAt:Date.now()-1800001});
  await f.tick();assert.deepEqual(f.retired,f.launched);assert.deepEqual(f.notices,[]);
  assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
  assert.equal(f.store.rooms.pending(f.old.id).length,1);
  f.finish(f.launched[0]!);await f.tick();assert.match(f.notices[0]!,/busy 30 min/);
});

test('回读设置冲突或房间版本改变均撤销准备，保留旧成员',async t=>{
  for(const mismatch of [true,false]){
    const f=setup(t);f.options.mismatch=mismatch;f.request();f.settle(true);await f.tick();
    if(!mismatch){f.store.rooms.setPaused(f.room.id,true);f.store.rooms.setPaused(f.room.id,false);}
    await f.tick();
    assert.deepEqual(f.retired,f.launched);assert.equal(f.retired.length,1);
    assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
  }
});

test('旧记录从 since、at 或更新时间恢复，短暂故障不能提前到期或无限续期',async t=>{
  t.mock.timers.enable({apis:['Date'],now:7_200_000});
  for(const source of ['since','at','updated']){
    const f=setup(t),k=key(f.old.id);
    f.request();f.settle(true);await f.tick();await f.tick();
    const saved=f.store.setting<Replacement>(k)!;
    const now=Date.now();
    f.store.setSetting(k,{...saved,since:source==='since'?now:0,at:source==='updated'?undefined:now,readyAt:undefined});
    f.options.idle=false;
    await f.tick();
    assert.equal(f.store.setting<Replacement>(k)?.phase,'waiting');
    t.mock.timers.tick(299_999);
    assert.deepEqual(f.service.status(f.room.id),[]);
    t.mock.timers.tick(1);
    assert.match(f.service.status(f.room.id)[0]!.en,/ready/);
    await f.tick();assert.deepEqual(f.retired,[]);
    t.mock.timers.tick(1_500_000);await f.tick();
    assert.deepEqual(f.retired,f.launched);
    assert.equal(f.store.rooms.roomFor(f.old.id)?.id,f.room.id);
  }
});

test('核验期间新消息、成员换代或归档，旧结果不得切换或接续后来的资格',async t=>{
  for(const change of ['message','leave','archive','session','route']){
    const f=setup(t),{store,old,room}=f;
    f.request();f.settle(true);await f.tick();await f.tick();
    const stage=f.launched[0]!,read=f.ports.adapter.list;
    f.ports.adapter.list=async(...args)=>{
      const agents=await read(...args);
      if(change==='message')store.rooms.accept({roomId:room.id,senderId:old.id,callId:'late',body:'不要重放',expectedRevision:room.revision,
        addressees:[{peerId:f.caller.id,replyRequired:true}]});
      if(change==='leave'){store.rooms.leave(room.id,old.id);store.rooms.join(room.id,old.id);}
      if(change==='archive')store.rooms.archive(room.id);
      if(change==='session')store.updatePeer(stage,{sessionId:'other-session'});
      if(change==='route')store.saveEndpoint({...store.endpoint(old.id)!,address:'other-address'});
      return agents;
    };
    await f.tick();
    assert.equal(store.rooms.roomFor(stage),undefined);
    assert.ok(!f.retired.includes(old.id));
    if(change==='message'){
      assert.ok(store.rooms.hasReplacementWork(store.rooms.membership(room.id,old.id)!.id));
      assert.equal(store.setting<Replacement>(key(old.id))?.phase,'waiting');
    }else{
      assert.deepEqual(f.service.status(room.id,Date.now()+300_000),[]);
      assert.equal(store.setting(key(old.id)),undefined);
      if(change==='session')assert.deepEqual(f.retired,[]);
      else assert.deepEqual(f.retired,[stage]);
    }
  }
});

test('归档后的迟到提交仅核销本次预约，仍在等待登记的候选不能参与别的协作',async t=>{
  const f=setup(t),{store,old,room}=f;
  f.options.unknown=true;
  f.request();f.settle(true);await f.tick();
  const stage=f.launched[0]!;
  store.rooms.archive(room.id);await f.tick();
  assert.equal(store.setting(key(old.id)),undefined);
  assert.equal(store.setting(stageKey(stage)),undefined);
  assert.equal(store.setting<ReplacementRelease>(custody(stage))?.phase,'checkLaunch');
  assert.throws(()=>store.rooms.create([old.id,stage]),{code:'peer_releasing'});
  f.bind(store.peer(stage));await f.tick();await f.tick();
  assert.deepEqual(f.retired,[stage]);
  assert.equal(store.setting<ReplacementRelease>(custody(stage))?.phase,'releaseStage');
  assert.equal(store.setting(retirement(stage)),undefined);
  assert.deepEqual(f.notices,[]);
});

test('孤立的旧标记转核销并按操作编号清除，单独回执不触发回收',async t=>{
  const f=setup(t),{store,old}=f;
  f.request();f.settle(true);await f.tick();
  const stage=f.launched[0]!,id=store.setting(stageKey(stage));
  store.deleteSetting(key(old.id));
  store.setSetting(receipt(old.id),randomUUID());
  await f.tick();await f.tick();
  assert.equal(store.setting(receipt(old.id)),undefined);
  assert.equal(store.setting(stageKey(stage)),undefined);
  assert.equal(store.setting<ReplacementRelease>(custody(stage))?.id,id);
  assert.deepEqual(f.retired,[stage]);
  assert.deepEqual(f.notices,[]);
});

test('同一轮巡检不能覆盖下一代候选预约，不用上次启动结果清空别人的回执',async t=>{
  const f=setup(t),{store,old,room}=f;
  f.request();f.settle(true);await f.tick();
  const stage=f.launched[0]!,newer=randomUUID();
  f.ports.lifecycle.verifyOwnedClaudeLaunch=async()=>{
    store.setSetting(stageKey(stage),newer);
    store.setSetting(receipt(stage),newer);
    store.rooms.archive(room.id);
  };
  await f.tick();
  assert.equal(store.setting(key(old.id)),undefined);
  assert.equal(store.setting(stageKey(stage)),newer);
  assert.equal(store.setting(receipt(stage)),newer);
  assert.deepEqual(f.retired,[]);
});
