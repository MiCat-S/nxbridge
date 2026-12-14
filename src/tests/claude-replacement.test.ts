import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {mkdirSync} from 'node:fs';
import {atomicJson} from '../shared/files.js';
import {ClaudeReplacements} from '../broker/profiles/claude-replacement.js';
import {PartnerProfiles,partnerProfileAction} from '../broker/profiles/partner-profile.js';
import {RoomCoordinator,type RoomCoordinatorPorts} from '../broker/rooms/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

function setup(t:TestContext){
  const home=temporary(t),store=new Store(':memory:');
  mkdirSync(path.join(home,'sessions'));
  const session=(pid:number,sessionId:string,unwatched:boolean)=>atomicJson(path.join(home,'sessions',pid+'.json'),{pid,sessionId,procStart:'test',kind:'bg',unwatched});
  t.after(()=>store.close());
  const register=(peer:Peer,model:string,pid:number)=>{
    const input=registration('claude',model,{model,effort:'high'});
    Object.assign(input.endpoint,{configHome:home,pid,roomCapability:1,nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:Date.now()},
      nativeProfile:{model,effective:{model,effort:'high'},observedAt:Date.now()}});
    saveNativeOwnership({version:1,home,configHome:home,peerId:peer.id,phase:'bound',id:randomUUID(),sessionId:model,
      handle:model,native:{pid,startedAt:'test'},createdAt:Date.now()});
    session(pid,model,true);
    return store.adopt(peer.id,input);
  };
  const old=register(store.placeholder('claude',home),'previous',process.pid),caller=store.register(registration('codex','caller'));
  store.setSetting('ownedClaudePolicy:'+old.id,{sessionId:old.sessionId,inboundAccept:false});
  const room=store.rooms.create([caller.id,old.id]),roster=new RoomCoordinator(store,{} as RoomCoordinatorPorts);
  const notices:string[]=[],retired:string[]=[],launched:string[]=[];
  const options={unknown:false,idle:true,mismatch:false,missing:false,decisionOnly:false};
  const retiring=new Set<string>();
  const ports:ConstructorParameters<typeof ClaudeReplacements>[3]={
    enabled:()=>true,blocked:()=>false,occupied:()=>false,profile:new PartnerProfiles(store,home,DEFAULT_CONFIG),pump:()=>{},
    swap:(...args)=>roster.replaceClaude(...args),notify:(_id,_key,message)=>notices.push(message),
    lifecycle:{
      prepare:async(peer,{stagedClaude}={})=>{
        stagedClaude!.authorize();stagedClaude!.beforeCreate();launched.push(peer.id);
        if(options.unknown)throw Error('创建回执超时');
        const next=register(peer,options.mismatch?'unexpected':'new',process.pid+1);
        const inboundAccept=stagedClaude!.permission==='prompting';
        store.setSetting('ownedClaudePolicy:'+peer.id,{sessionId:next.sessionId,inboundAccept});
        const ep=store.endpoint(peer.id)!;
        if(options.decisionOnly)store.saveEndpoint({...ep,nativePermission:{...ep.nativePermission!,mode:'unknown'},
          nativeDecision:{bash:'allow',observedAt:Date.now()},nativeInbound:{policy:'accept',source:'flag',observedAt:Date.now()}});
      },
      reconcileUnregisteredCreation:async()=>{throw Error('仍未确认');},
      verifyOwnedClaudeLaunch:async()=>{},ownedClaudeLaunchReady:()=>true,claudeReplacementIdle:peer=>peer.state==='ready',
      queueRetirements:ids=>{retired.push(...ids);for(const id of ids)retiring.add(id);return ids;},
      retirements:()=>Object.fromEntries([...retiring].map(id=>[id,{attempts:0,nextAt:0}])),
    },
    adapter:{list:async()=>[{kind:'background',sessionId:'previous',id:'previous',pid:process.pid,status:options.idle?'idle':'busy'},
      ...options.missing?[]:[{kind:'background',sessionId:'new',id:'new',pid:process.pid+1,status:'idle'}]],
      discover:async()=>undefined},
  };
  const restart=()=>new ClaudeReplacements(store,home,DEFAULT_CONFIG,ports),service=restart();
  let decide:(approved:boolean)=>void;
  const request=()=>service.request(caller,old,{model:'new'},(form,settle)=>{
    assert.match(form.message,/新的会话不会带上原来的对话内容/);decide=settle;return{request_id:'request'};
  });
  const finish=(id:string)=>{
    retiring.delete(id);
    store.deactivate(id);store.updatePeer(id,{state:'offline'});
    store.setSetting('claudeReplacementReceipt:'+id,store.setting('claudeReplacementRetire:'+id));
  };

  const tick=()=>restart().tick();
  return{service,store,old,room,caller,options,notices,launched,retired,retiring,request,settle:(answer:boolean)=>decide(answer),tick,finish,session};
}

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
  assert.match(f.service.status(f.room.id)[0]!.zh,/不会重复启动/);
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
  f.finish(f.old.id);await f.tick();await f.tick();
  assert.equal(f.notices.length,2);assert.match(f.notices[0]!,/starts with no prior context/);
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
