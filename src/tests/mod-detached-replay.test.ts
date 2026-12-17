import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {confirmClosedCommand,confirmClosedText} from '../app/commands/open-command.js';
import {modProblem} from '../broker/health/mod-status.js';
import {takeoverWaitProblem} from '../broker/health/takeover-wait.js';
import {DetachedModControl,detachedModToken} from '../broker/recovery/mod-detached.js';
import type {DetachedModEvidence} from '../broker/recovery/mod-detached-evidence.js';
import {recordManagedAdoption,type Takeover,type Takeovers} from '../broker/recovery/takeover.js';
import {writeOwnedModRefresh,type OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import {nativeOwnership} from '../process/owned-native.js';
import {BridgeError} from '../shared/errors.js';
import {lifecycle} from './support/broker-fixture.js';
import {backgroundFixture} from './support/mod-background.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={pending:boolean;held:boolean;code:string;since:number;token:boolean;observing:boolean;stops:number;readiness:string;user_step:string};

function replay(t:TestContext,launch:boolean){
  const start=Date.now();
  t.mock.timers.enable({apis:['Date'],now:start});
  const {store,broker,peer,group,adapter}=backgroundFixture(t,'room',randomUUID());
  const id=peer.id,sessionId=peer.sessionId!,home=broker.home,ep=store.endpoint(id)!,life=lifecycle(broker);
  const takeovers=(broker as unknown as {takeovers:Takeovers}).takeovers;
  const native=nativeOwnership(home,id)!;
  const refresh:OwnedModRefresh={sessionId,roomId:group.id,membershipId:store.cooperationFor(id)!.membershipId,
    phase:launch?'launching':'stopping',committed:true,targetRevision:'新版',scope:'原请求',at:start,startedAt:start,
    backgroundStartedAt:start,affinity:{configHome:home},
    source:{epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,pid:ep.pid!,procStart:ep.procStart!,generationFormat:ep.generationFormat},
    stopActuator:{kind:'native',launchId:native.id,handle:native.handle!},
    ...(launch?{launchPendingSince:start,nativeLaunchId:randomUUID()}:{})};
  writeOwnedModRefresh(store,id,refresh);
  store.updatePeer(id,{owner:'user'});
  let clock=0,version=0,writing=0,stops=0,owned=false,unreadable=false,baseline=false;
  let receipt:DetachedModEvidence['receipt'],noHandle=false,reviews=0;
  let foreground:DetachedModEvidence['foreground']='idle';
  let exit:DetachedModEvidence['exit'],claim:(()=>void)|undefined,oldToken:string|undefined;
  const windows=new Map<string,number>();
  t.mock.method(performance,'now',()=>clock);
  const tick=(ms:number)=>{clock+=ms;t.mock.timers.tick(ms);};
  const peerNow=()=>store.peer(id);
  const create=()=>new DetachedModControl({home,store,enabled:()=>peerNow().enabled!==false,paused:()=>false,wake:()=>{},background:()=>{},
    stop:async(_peer,_subject,_proof,commit,review)=>{
      if(review){reviews++;assert.equal(commit(clock,noHandle?undefined:native.handle),false);return;}
      assert.ok(!receipt);
      claim=()=>{if(commit())stops++;};
    }},
    async(_env,_peer,subject)=>{
      const witnesses=[...windows.values()].map(pid=>({pid,procStart:'窗口'+pid}));
      const before=version;
      const proof=owned&&!subject.releasedAt?{kind:'native' as const,proof:native}:undefined;
      return{exit,live:proof?'owned':witnesses.length||receipt?'other':exit?'none':'unknown',owned:proof,receipt,witnesses,
        foreground,current:()=>before===version,
        transcript:unreadable?undefined:{configHome:home,file:sessionId,stamp:String(writing),modifiedAt:start}};
    });
  let control=create();

  store.onClaudeActivity=undefined;
  const patrol=()=>control.patrol(peerNow());
  const status=()=>control.status(peerNow());
  const offered=()=>{
    const cmd=status()?.user_step;
    return cmd?.startsWith('nxbridge confirm-closed ')?cmd.split(' ').at(-1):undefined;
  };
  const confirm=(value:string)=>control.confirm(id,value,()=>{});
  const step=async(event:string)=>{
    const lease=takeovers.get(id),leaseKey='takeover:'+id;
    const current=offered();
    if(current&&event!=='oldToken')oldToken=current;
    switch(event){
      case'stop':case'launch':return;
      case'ms299999':tick(299999);return;
      case'ms119999':tick(119999);return;
      case'rollback':t.mock.timers.setTime(Date.now()-3600000);return;
      case'ms14999':tick(14999);return;
      case'ms30000':tick(30000);return;
      case'ms5000':tick(5000);return;
      case'ms1':tick(1);return;
      case'poll':

        if(!baseline)tick(30000);
        baseline=false;break;
      case'almost':tick(29999);break;
      case'tick':tick(1);break;
      case'offer':break;
      case'confirm':{
        const result=await confirm(current??oldToken!);
        if(current){assert.ok('window' in result);baseline=true;}
        else assert.deepEqual(result,{confirmed:true,expired:true});
        return;
      }
      case'wrongToken':case'oldToken':{
        const wrong=event==='oldToken'?oldToken!:randomUUID();
        assert.deepEqual(await confirm(wrong),{confirmed:true,expired:true});
        return;
      }
      case'adopt':recordManagedAdoption(store,peerNow(),registration('claude',sessionId,{endpoint:ep}));return;
      case'takeover':{
        assert.ok(lease);
        store.setSetting(leaseKey,{...lease,wait:{reason:'opaque',since:Date.now(),assertAfterMs:0,token:randomUUID()}});
        return;
      }
      case'windowConfirm':{
        const value=takeovers.wait(id)?.token;
        assert.ok(value&&!detachedModToken(value));

        const probe=takeovers as unknown as {inspect:(lease:Takeover)=>Promise<unknown>};
        t.mock.method(probe,'inspect',async()=>({unchanged:()=>true,result:{verdict:'unknown',assertAfterMs:0}}));
        await takeovers.confirmClosed(id,value,()=>{});
        return;
      }
      case'returned':
        assert.ok(lease?.assertedAt);
        store.deleteSetting(leaseKey);store.deleteSetting('managedAdopted:'+id);
        store.updatePeer(id,{owner:'nxbridge'});return;
      case'binding':store.bindings.save({...store.bindings.current(id)!,epoch:randomUUID()});return;
      case'session':store.updatePeer(id,{sessionId:randomUUID()});return;
      case'disable':case'enable':store.updatePeer(id,{enabled:event==='enable'});return;
      case'leave':store.rooms.leave(group.id,id);return;
      case'rejoin':store.rooms.join(group.id,id);return;
      case'restart':control=create();claim=undefined;owned=false;baseline=true;return;
      case'noLive':owned=false;break;
      case'unverifiedReceipt':receipt='unverified';owned=false;break;
      case'noHandle':case'receipt':owned=false;noHandle=event==='noHandle';receipt={kind:'native',proof:native};break;
      case'otherAlive':owned=false;receipt='unverified';break;
      case'ownedAlive':case'lateLaunch':owned=true;receipt=undefined;break;
      case'ownedStop':
        if(!claim){
          assert.ok(store.setting<{pending?:{stop?:{receipt?:boolean}}}>('modDetached:'+id)?.pending?.stop?.receipt);
          return;
        }
        try{claim();}catch(error){if(!(error instanceof BridgeError&&error.code==='session_changed'))throw error;}
        return;
      case'turn':case'idle':foreground=event==='turn'?'busy':'idle';owned=false;receipt=undefined;version++;baseline=foreground==='idle';break;
      case'closeAfterWrite':foreground='none';writing++;version++;break;
      case'idleWrite':writing++;break;
      case'writer':case'A':case'B':windows.set(event,event==='A'?70001:event==='B'?70002:70003);break;
      case'foreignExit':case'exitA':case'exitB':windows.delete(event==='foreignExit'?'writer':event.slice(4));break;
      case'sourceDead':if(!launch)exit='dead';break;
      case'dead':case'reboot':exit=event;owned=false;receipt=undefined;windows.clear();break;
      case'unreadable':unreadable=true;break;
      case'readable':unreadable=false;break;
      default:assert.fail('未实现事件 '+event);
    }
    await patrol();
  };
  const frame=():Frame=>{
    const before=store.rawSetting('modDetached:'+id),row=status(),wait=takeovers.wait(id,'member');
    assert.ok(!row||!wait,'不能同时展示接管与原请求');
    const problem=wait?takeoverWaitProblem({...peerNow(),member_id:id},wait,Date.now()):
      row&&modProblem(id,row.state==='conflict'?'takeover_wait':'claude_mod_restart',row);
    const readiness=wait?.reason==='asserted'?'observing':row?.readiness??'';
    const token=offered();
    if(token)assert.match(token,/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(store.rawSetting('modDetached:'+id),before);
    return{pending:!!store.setting('modReloadRestart:'+id),held:life.isRestarting(id)||!!wait,
      code:problem?.code??'',since:problem?.since===undefined?-1:problem.since-start,token:!!token,
      observing:!!row?.readiness,readiness,stops,user_step:problem?.zh.includes('nxbridge confirm-closed')?'confirm-closed':
        row?.user_step==='claude stop '+native.handle?'manual':''};
  };
  return{frame,step,tick,confirm,offered,patrol,store,id,control,broker,adapter,status,reviews:()=>reviews};
}

for(const [name,frames] of modelTraces<Frame>('modDetached'))test('Quint 原后台请求结算 '+name,async t=>{
  const f=replay(t,frames[0]!.event==='launch');
  for(const [i,{event,state}] of frames.entries()){
    await f.step(event);
    assert.deepEqual(f.frame(),state,name+' #'+i+' '+event);
  }
});

test('原后台确认先核验独立终端，过期与已结算的旧命令各自返回一次说明',async t=>{
  const f=replay(t,false);
  f.tick(300000);await f.patrol();
  const value=f.offered()!;
  await assert.rejects(f.broker.dispatch('open.confirm-closed',{peer_id:f.id,lease_token:value}),{code:'user_terminal_required'});
  assert.equal(f.offered(),value);
  const args=['--member',f.id,'--lease',value],origin=async()=>({pid:1,procStart:'1',tty:true});
  const call=async<T>()=>await f.confirm(value) as T;
  assert.ok((await confirmClosedCommand(args,{origin,call})).window);
  assert.match(confirmClosedText(await confirmClosedCommand(args,{origin,call})),/失效.*nxbridge status/);
  await f.step('dead');
  assert.match(confirmClosedText(await confirmClosedCommand(args,{origin,call})),/已.*处理.*不需要/);
});

test('读取中断、时钟倒退、巡检间隔过长和重启都不能把停测时间计入静默',async t=>{
  const f=replay(t,false);
  f.tick(300000);await f.patrol();await f.step('confirm');
  const sample=async(ms:number)=>{f.tick(ms);await f.patrol();};
  for(const change of ['gap','unreadable','rollback','restart']){
    await f.patrol();
    await sample(40000);await sample(40000);
    if(change==='gap')await sample(45001);
    if(change==='unreadable'){await f.step('unreadable');await f.step('readable');}
    if(change==='rollback'){t.mock.timers.setTime(Date.now()-1000);await f.patrol();}
    if(change==='restart')await f.step('restart');
    assert.equal(f.frame().observing,true,change);
    await f.patrol();await sample(40000);
    assert.equal(f.frame().held,true,change);
    if(change!=='restart'){await f.step('unreadable');await f.step('readable');}
  }
  await sample(40000);await sample(39999);assert.equal(f.frame().held,true);
  await sample(1);assert.equal(f.frame().held,false);
  await f.step('idleWrite');assert.equal(f.frame().held,true);
  await f.step('dead');assert.equal(f.frame().held,true);
  await sample(300000);assert.ok(f.offered());await f.step('confirm');await f.patrol();
  for(let i=0;i<3;i++)await sample(40000);
  assert.equal(f.frame().held,false);
});

test('已核实的前台回合写完直接关窗，确认与恢复后的巡检都从关窗后重新取基线',async t=>{
  const f=replay(t,false);
  f.tick(300000);await f.patrol();await f.step('confirm');
  await f.step('turn');await f.step('closeAfterWrite');
  assert.equal(f.frame().observing,true);
  for(let i=0;i<4;i++)await f.step('poll');
  assert.equal(f.frame().held,false);
  await f.step('turn');await f.step('closeAfterWrite');
  assert.equal(f.frame().held,false);
  await f.step('idleWrite');
  assert.equal(f.frame().code,'takeover_wait');
});

test('物理停止的五分钟从首次提交起算，等待空闲、重试和丢失回执不挪动它',async t=>{
  const f=replay(t,false),key='modReloadRestart:'+f.id,original=f.store.setting<OwnedModRefresh>(key)!;
  f.tick(400000);
  const stopPendingSince=Date.now();
  writeOwnedModRefresh(f.store,f.id,{...original,at:stopPendingSince,stopPendingSince});
  await f.patrol();assert.equal(f.frame().code,'');
  f.tick(299999);
  writeOwnedModRefresh(f.store,f.id,{...original,stopPendingSince,phase:'failed',at:Date.now(),stopAttempts:2,code:'claude_mod_stop_unconfirmed'});
  await f.patrol();assert.equal(f.offered(),undefined);
  f.tick(1);await f.patrol();assert.ok(f.offered());assert.equal(f.frame().since,400000);
  writeOwnedModRefresh(f.store,f.id,{...original,at:stopPendingSince});
  await f.patrol();assert.equal(f.frame().since,400000);
});

test('事务提交后合并前台活动，只为同代已核实的短回合重取基线，活动作废旧的停止资格',async t=>{
  const f=replay(t,false),{store,id}=f,ep=store.endpoint(id)!;
  const jobs:Promise<void>[]=[];
  let reads=0,writing=0,stop:(()=>void)|undefined,owned=false;
  const proof=nativeOwnership(f.broker.home,id)!;
  const controller=new DetachedModControl({
    store,home:f.broker.home,enabled:()=>true,paused:()=>false,wake:()=>{},
    background:(_id,work)=>jobs.push(work()),stop:async(_peer,_subject,_sample,claim)=>{stop=claim;},
  },async()=>{
    reads++;
    return{foreground:'idle',writer:ep,current:()=>true,
      live:owned?'owned':'unknown',owned:owned?{kind:'native',proof}:undefined,
      transcript:{file:'会话',stamp:String(writing),configHome:f.broker.home,modifiedAt:1}};
  });
  const patrol=()=>controller.patrol(store.peer(id));
  store.onClaudeActivity=id=>controller.activity(id);
  f.tick(300000);await patrol();
  assert.ok('window' in await controller.confirm(id,f.offered()!,()=>{}));await patrol();
  store.saveEndpoint({...ep,seenAt:Date.now()});
  assert.throws(()=>store.transaction(()=>{store.updatePeer(id,{state:'busy'});throw Error('回滚');}),/回滚/);
  assert.equal(jobs.length,0);
  const turn=(procStart:string)=>{
    store.transaction(()=>{
      store.saveEndpoint({...ep,procStart,nativeHealth:{...ep.nativeHealth!,state:'running'}});
      store.saveEndpoint(ep);
      writing++;
    });
  };
  const before=reads;
  turn(ep.procStart!);
  assert.equal(jobs.length,1);await jobs[0];assert.equal(reads,before+1);
  assert.equal(f.frame().observing,true);
  turn('另一代');await jobs[1];assert.equal(f.frame().observing,false);
  owned=true;await patrol();assert.ok(stop);
  const old=stop;
  store.updatePeer(id,{state:'busy'});
  assert.throws(old,{code:'session_changed'});
  await jobs.at(-1);assert.ok(stop);stop();
  assert.throws(stop,{code:'session_changed'});
  await patrol();assert.throws(stop,{code:'session_changed'});
});

test('短回合跨交接只消费一次，旧会话冲突不拦截另一会话，切回后仍保留',async t=>{
  const f=replay(t,false),{id,store}=f,peer=store.peer(id),ep=store.endpoint(id)!;
  f.tick(300000);await f.patrol();await f.step('confirm');
  for(let i=0;i<5;i++)await f.step('poll');
  assert.equal(f.frame().held,false);
  const key='modDetached:'+id;
  const make=()=>new DetachedModControl({
    store,home:f.broker.home,enabled:()=>true,paused:()=>false,wake:()=>{},background:()=>{},stop:async()=>assert.fail(),
  },async()=>({foreground:'idle',writer:ep,live:'unknown',current:()=>true,
    transcript:{file:peer.sessionId!,stamp:String(writing),configHome:f.broker.home,modifiedAt:1}}));
  let writing=1;

  store.updatePeer(id,{state:'busy'});store.updatePeer(id,{state:'ready'});
  const current=make();
  assert.equal(await current.patrol(peer),false);
  assert.equal(store.setting<{turn?:string}>(key)?.turn,undefined);
  const launches=[randomUUID(),randomUUID()];
  for(const launch of launches)current.reserveSuccessor(peer,()=>launch);
  assert.deepEqual(store.setting<{watches:{successors:string[]}[]}>(key)?.watches[0]?.successors,launches);
  writing++;
  const next=make();
  assert.equal(await next.patrol(peer),true);
  assert.equal(next.status(peer)?.state,'conflict');
  const other=store.updatePeer(id,{sessionId:randomUUID()});
  assert.equal(await next.patrol(other),false);
  assert.equal(next.status(other),undefined);
  assert.equal(lifecycle(f.broker).isRestarting(id),false);
  store.updatePeer(id,{sessionId:peer.sessionId});
  assert.equal(lifecycle(f.broker).isRestarting(id),true);
});

test('五分钟按持续等待计时，系统回拨不隐藏确认入口，正常观察和短暂忙碌保持静默',async t=>{
  const f=replay(t,false);
  f.tick(299999);await f.patrol();assert.equal(f.status(),undefined);
  t.mock.timers.setTime(Date.now()-3600000);
  f.tick(1);await f.patrol();assert.ok(f.offered());
  await f.step('confirm');assert.equal(f.status()?.quiet,true);
  await f.step('turn');f.tick(299999);await f.patrol();assert.equal(f.status()?.quiet,true);
  f.tick(1);await f.patrol();assert.equal(f.status()?.quiet,false);
  await f.step('idle');assert.equal(f.status()?.quiet,true);
});

test('停止只在空闲复核后计次，慢盘点不消耗时限，重启和换进程不能绕过重试限制',async t=>{
  const f=replay(t,true),{store,id,adapter}=f,life=lifecycle(f.broker);
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready'}),ep=store.endpoint(id)!;
  const original=store.setting<OwnedModRefresh>('modReloadRestart:'+id)!;
  writeOwnedModRefresh(store,id,{...original,detached:true});
  store.saveEndpoint({...ep,configHome:f.broker.home});
  const native=nativeOwnership(f.broker.home,id)!;
  let proof=native,spawned=0,busy=true,delay=0,reviews=0;
  adapter.detachedStopHandle=async()=>{reviews++;return proof.handle;};
  adapter.assertIdleWorkload=async()=>{
    f.tick(6100);
    if(busy)throw new BridgeError('runtime_workload_active','还有任务');
  };
  adapter.stopDetachedBackground=async(_target,_expected,prepare)=>{
    const commit=await prepare({status:'idle'});
    f.tick(delay);
    commit();spawned++;
  };
  const create=()=>new DetachedModControl({...life.detachedMod['ports'],clock:undefined},async()=>({
    foreground:'none',live:'owned',owned:{kind:'native',proof},current:()=>true,
  }));
  let controller=create();
  const patrol=()=>controller.patrol(peer);
  await patrol();assert.equal(spawned,0);
  busy=false;delay=5001;await patrol();assert.equal(spawned,0);
  delay=0;await patrol();assert.equal(spawned,1);
  controller=create();f.tick(14999);await patrol();assert.equal(spawned,1);
  f.tick(1);proof={...native,handle:'abbaabcd'};await patrol();assert.equal(spawned,1);
  proof=native;await patrol();assert.equal(spawned,2);
  f.tick(30000);await patrol();assert.equal(spawned,3);
  assert.equal(controller.status(peer),undefined);
  controller=create();f.tick(60000);await patrol();assert.equal(spawned,3);
  assert.equal(controller.status(peer)?.user_step,'claude stop '+native.handle);
  controller=create();assert.equal(controller.status(peer)?.user_step,undefined);
  await patrol();assert.equal(controller.status(peer)?.user_step,'claude stop '+native.handle);
  f.tick(30000);assert.equal(controller.status(peer)?.user_step,undefined);
  await patrol();assert.equal(controller.status(peer)?.user_step,'claude stop '+native.handle);
  f.tick(269999);await patrol();assert.equal(reviews,1);
  f.tick(1);await patrol();assert.equal(reviews,2);assert.equal(spawned,3);
  proof={...native,handle:'bbbbbbbb'};await patrol();assert.equal(controller.status(peer)?.user_step,undefined);
  proof=native;await patrol();assert.equal(reviews,2);
  assert.equal(controller.status(peer)?.user_step,undefined);
  f.tick(300000);
  adapter.detachedStopHandle=async()=>{
    reviews++;
    f.tick(11000);
    await controller.patrol(peer,true);
    await patrol();
    assert.match(controller.status(peer)!.status_text.zh,/正在重新核对/);
    return proof.handle;
  };
  await patrol();assert.equal(reviews,3);
  assert.equal(controller.status(peer)?.user_step,'claude stop '+native.handle);
  controller.activity(id);assert.equal(controller.status(peer)?.user_step,undefined);
  await patrol();assert.equal(reviews,3);
  busy=true;
  for(const expected of [4,5]){
    f.tick(300000);await patrol();assert.equal(reviews,expected);
    const failed=controller.status(peer)!;
    assert.equal(failed.user_step,undefined);
    assert.match(failed.status_text.zh,/先保存.*再重启电脑/);
    assert.doesNotMatch(failed.status_text.zh,/任务管理器|claude stop|正在重新核对/);
    await patrol();assert.equal(reviews,expected);
  }
  busy=false;f.tick(300000);await patrol();assert.equal(reviews,6);
  assert.equal(controller.status(peer)?.user_step,'claude stop '+native.handle);
  assert.equal(spawned,3);
});

test('旧资格巡检期间离房再入，同一成员的新资格等待独立复核且只调度一次',async t=>{
  const f=replay(t,true),{id,store}=f,life=lifecycle(f.broker);
  const memberships:(string|null|undefined)[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  t.mock.method(life.detachedMod,'patrol',async()=>{
    memberships.push(store.cooperationFor(id)?.membershipId);
    await gate;return true;
  });
  const first=life.schedulePairedRecovery(id,false);
  assert.equal(memberships.length,1);
  await f.step('leave');await f.step('rejoin');
  const member=store.cooperationFor(id)!;
  assert.notEqual(memberships[0],member.membershipId);
  const second=life.schedulePairedRecovery(id,false),third=life.schedulePairedRecovery(id,true);
  assert.equal(memberships.length,1);
  release();await Promise.all([first,second,third]);
  assert.deepEqual(memberships,[memberships[0],member.membershipId]);
  assert.equal(life.recoveryWork(id),undefined);
});
