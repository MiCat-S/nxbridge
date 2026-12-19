import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {
  BROKER_OUTAGE_COOLDOWN_MS,BROKER_OUTAGE_DELAY_MS,BROKER_OUTAGE_ENQUEUED_MS,BROKER_OUTAGE_GAP_MS,
  BROKER_OUTAGE_RESERVATION_MS,BROKER_OUTAGE_STABLE_MS,brokerOutageNotice,brokerOutageState,
  brokerRecoveryNotice,claimBrokerOutageEnqueue,observeBrokerReachable,releaseBrokerOutageClaim,type OutageClaimant,
} from '../broker/broker-outage.js';
import {noticeSignal} from '../broker/health/notice-policy.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {modelTraces} from './support/model-traces.js';
import {temporaryDirectory} from './support/temporary.js';

const actor=(host:OutageClaimant['host'],name:string,pid:number):OutageClaimant=>
  ({host,peerId:'成员-'+name,sessionId:'会话-'+name,pid,procStart:'进程-'+name,roomScope:'资格-'+name});
const claude=actor('claude','甲',101),codex=actor('codex','乙',102);
const pair:OutageClaimant={host:'codex',peerId:'配对成员',sessionId:'会话-旧配对',pid:103,procStart:'进程-旧配对'};
const alive=async()=>['alive' as const];
function fixture(t:test.TestContext){
  const {directory,cleanup}=temporaryDirectory();
  t.after(cleanup);mkdirSync(path.join(directory,'run'));
  return directory;
}
async function qualify(home:string,start=1000){
  for(let elapsed=0;elapsed<BROKER_OUTAGE_DELAY_MS;elapsed+=BROKER_OUTAGE_GAP_MS)
    assert.equal(await brokerOutageNotice(home,claude,{now:start+elapsed,admit:false},alive),undefined);
  return start+BROKER_OUTAGE_DELAY_MS;
}
function stable(home:string,start:number){
  for(let elapsed=BROKER_OUTAGE_GAP_MS;elapsed<=BROKER_OUTAGE_STABLE_MS;elapsed+=BROKER_OUTAGE_GAP_MS)
    observeBrokerReachable(home,start+elapsed);
  return start+BROKER_OUTAGE_STABLE_MS;
}
function privateNotice(notice:RuntimeNotice,where:string){
  assert.equal(notice.claimedBy,undefined,where);
  assert.doesNotMatch(JSON.stringify(notice),/会话-|成员-|进程-|资格-/,where);
}

function delayedExit(home:string,options?:{observedAt:number;now:number}){
  let resume!:()=>void;
  const pending=brokerOutageNotice(home,codex,options,async()=>{
    await new Promise<void>(resolve=>{resume=resolve;});
    return ['dead'];
  });
  return ()=>{resume();return pending;};
}

interface Frame {phase:string;owner:string;attempt:number;effect:string}
for(const [name,steps] of modelTraces<Frame>('roomOutage'))test('断线共用账本逐帧回放 Quint '+name,async t=>{
  const home=fixture(t),attempts=new Map<string,number>();
  let now=await qualify(home),window=claude,startup=false,blocked=false,reachableAt:number|undefined,deniedAt=0;
  let signal='',previous='',passive='',epoch=brokerOutageState(home)!.epoch;
  for(const [index,{event,state}] of steps.entries()){
    const where=name+' 第 '+index+' 帧 '+event;
    let effect='none';
    switch(event){

      case 'init':case 'markerUnknown':case 'bodyUnknown':case 'restart':break;
      case 'startup':startup=true;break;
      case 'startupEnd':startup=false;now=await qualify(home,now);break;
      case 'block':case 'allow':blocked=event==='block';break;
      case 'rebind':case 'rejoin':window={...window,roomScope:window.roomScope+'-'+event};break;
      case 'managed':case 'wrongHook':case 'rpcUnknown':{

        const mod=event==='managed';
        assert.equal(await brokerOutageNotice(home,mod?window:codex,{now,admit:!mod},alive,()=>undefined),undefined,where);
        break;
      }
      case 'ledgerBusy':{
        const db=new DatabaseSync(path.join(home,'run','broker-outage.db'));
        try{
          db.exec('BEGIN IMMEDIATE');
          assert.equal(await brokerOutageNotice(home,codex,{now},alive),undefined,where);
        }finally{db.close();}
        break;
      }
      case 'pair':case 'codex':{
        const notice=await brokerOutageNotice(home,event==='pair'?pair:codex,{now,suppressed:startup},alive);

        if(notice?.wake)effect='body';
        else if(notice)privateNotice(notice,where);
        break;
      }
      case 'concurrentProbe':{
        const finish=delayedExit(home,{observedAt:now,now:now+2});
        const other=await brokerOutageNotice(home,actor('claude','丙',104),{now:++now,admit:false},alive);
        assert.equal(other?.wake,false,where);
        now++;
        const notice=await finish();
        if(notice?.wake)effect='body';
        if(notice)privateNotice(notice,where);
        break;
      }
      case 'claude':{
        const notice=await brokerOutageNotice(home,window,{admit:false,now,suppressed:startup,eligible:!blocked},alive);
        if(!notice)break;
        privateNotice(notice,where);
        const offered=noticeSignal(notice);
        if(offered.wake){
          if(offered.id!==signal){previous=signal;signal=offered.id;}
          if(!attempts.has(signal))attempts.set(signal,attempts.size+1);
          assert.ok(signal.length<=128,where);
          effect='signal';
        }else{
          passive=offered.id;assert.notEqual(passive,signal,where);effect='passiveSignal';
        }
        break;
      }
      case 'enqueue':case 'oldEnqueue':
        if(claimBrokerOutageEnqueue(home,window,event==='enqueue'?signal:previous,now))effect='marker';
        break;
      case 'denied':case 'oldDenied':
        if(event==='denied')deniedAt=now;
        releaseBrokerOutageClaim(home,window,event==='denied'?signal:previous,undefined,now);
        break;
      case 'prepare':case 'oldPrepare':case 'passivePrepare':{
        const id=event==='prepare'?signal:event==='oldPrepare'?previous:passive;
        assert.ok(id,where);
        const body=await brokerOutageNotice(home,window,{now,noticeId:id,eligible:!blocked,suppressed:startup},alive);
        if(body){
          privateNotice(body,where);assert.equal(body.id,id,where);assert.ok(body.message,where);
          effect=body.wake?'body':'passiveBody';
        }
        break;
      }
      case 'timeout':case 'expire':{
        const claim=brokerOutageState(home)?.claim;
        if(claim&&claim.state!=='admitted'){
          now=claim.at+(claim.state==='reserved'?BROKER_OUTAGE_RESERVATION_MS:BROKER_OUTAGE_ENQUEUED_MS)+1;

          if(event==='expire')await brokerOutageNotice(home,pair,{now,eligible:false,admit:false},alive);
        }
        break;
      }
      case 'backoffLastMs':now=deniedAt+59999;break;
      case 'backoffEnd':now=deniedAt+60000;break;
      case 'cooled':now=brokerOutageState(home)!.lastWakeAt!+BROKER_OUTAGE_COOLDOWN_MS;break;
      case 'reachable':reachableAt=now;observeBrokerReachable(home,now);now++;break;
      case 'sameHeartbeat':{
        const before=brokerOutageState(home)!,heartbeat=before.interruptedHeartbeatAt;
        assert.ok(heartbeat!==undefined&&before.healthySince===undefined,where);

        observeBrokerReachable(home,heartbeat);
        assert.deepEqual(brokerOutageState(home),before,where);
        break;
      }
      case 'stable':if(reachableAt!==undefined)now=stable(home,reachableAt);break;
      case 'staleFailure':{
        const before=brokerOutageState(home)!,heartbeat=before.healthyAt;
        assert.ok(heartbeat!==undefined,where);

        now++;
        assert.equal(await brokerOutageNotice(home,window,{now,observedAt:heartbeat-1,admit:false},alive),undefined,where);
        assert.deepEqual(brokerOutageState(home),before,where);
        break;
      }
      case 'down':{
        reachableAt=undefined;
        if(brokerOutageState(home)?.closedAt===undefined)observeBrokerReachable(home,now,false);
        else{
          now=await qualify(home,now+1);attempts.clear();
          const next=brokerOutageState(home)!.epoch;assert.notEqual(next,epoch,where);epoch=next;
        }
        break;
      }
      default:assert.fail(where);
    }
    const ledger=brokerOutageState(home)!;
    assert.equal(ledger.epoch,epoch,where);
    const closed=ledger.closedAt!==undefined,claim=closed?undefined:ledger.claim;
    if(reachableAt!==undefined&&!closed)assert.equal(ledger.healthyAt,reachableAt,where);
    const phase=closed?'closed':claim?.state??'free';
    const owner=claim?claim.roomScope===undefined?'pair':claim.host:'none';

    const attempt=owner==='claude'?attempts.get('broker-outage:'+epoch+':'+claim?.attemptId):0;
    assert.deepEqual({phase,owner,attempt,effect},state,where);
  }
});

test('房间主动票只在原窗口和事件阶段生效，预约及入队截止毫秒仍有效',async t=>{
  const home=fixture(t),at=await qualify(home);
  const signal=(await brokerOutageNotice(home,claude,{now:at,admit:false},alive))!;
  const prepare=(who:OutageClaimant,id:string,now:number)=>brokerOutageNotice(home,who,{now,noticeId:id},alive);
  assert.equal(await brokerOutageNotice(home,claude,{now:at},alive),undefined);
  assert.equal(await prepare(claude,signal.id,at),undefined);
  const other={...claude,procStart:'另一原生代次'};
  assert.equal(claimBrokerOutageEnqueue(home,other,signal.id,at),false);
  releaseBrokerOutageClaim(home,other,signal.id,undefined,at);
  const enqueued=at+BROKER_OUTAGE_RESERVATION_MS;
  assert.equal(claimBrokerOutageEnqueue(home,claude,signal.id,enqueued),true);
  releaseBrokerOutageClaim(home,claude,signal.id,'reserved',enqueued);
  assert.equal(await prepare(other,signal.id,enqueued),undefined);
  assert.equal(await prepare(claude,'broker-outage:'+signal.epoch,enqueued),undefined);
  const body=await prepare(claude,signal.id,enqueued+BROKER_OUTAGE_ENQUEUED_MS);
  assert.equal(body?.wake,true);assert.equal(body?.id,signal.id);
});

test('探测旧领取者期间已换票，迟到的进程退出结果不能释放新预约',async t=>{
  const home=fixture(t),start=await qualify(home),now=start+BROKER_OUTAGE_RESERVATION_MS+1;
  const first=(await brokerOutageNotice(home,claude,{now:start,admit:false},alive))!;
  let renewed='';
  const passive=await brokerOutageNotice(home,codex,{now},async()=>{
    renewed=(await brokerOutageNotice(home,claude,{now,admit:false},alive))!.id;
    return ['dead'];
  });
  assert.notEqual(renewed,first.id);assert.equal(passive?.wake,false);
  assert.equal(claimBrokerOutageEnqueue(home,claude,renewed,now),true);
  const receipt={now,noticeId:renewed};
  assert.equal(await brokerOutageNotice(home,claude,receipt,alive,()=>undefined),undefined);
  assert.equal((await brokerOutageNotice(home,claude,receipt,alive))?.wake,true);
});

test('慢速探测期间协调器已恢复，迟到的退出结果不能清除心跳或接管预约',async t=>{
  const home=fixture(t),start=await qualify(home);
  t.mock.timers.enable({apis:['Date'],now:start});
  assert.ok((await brokerOutageNotice(home,claude,{admit:false},alive))?.wake);
  t.mock.timers.tick(1);

  const finish=delayedExit(home);
  t.mock.timers.tick(1);observeBrokerReachable(home);
  const recovered=brokerOutageState(home)!;
  assert.equal(recovered.healthyAt,Date.now());
  t.mock.timers.tick(1);
  assert.equal(await finish(),undefined);
  assert.deepEqual(brokerOutageState(home),recovered);
  t.mock.timers.tick(1);
  assert.ok((await brokerOutageNotice(home,codex,{},async()=>['dead']))?.wake,'恢复后新发起的断线探测可以接手');
});

for(const change of ['同票入队','正文已准入','主动退票','新票也已过期'])
test('断线探测只可接手原窗口未准入的同一次领取：'+change,async t=>{
  const home=fixture(t),at=await qualify(home);
  const first=(await brokerOutageNotice(home,claude,{now:at,admit:false},alive))!;
  const renewedAt=at+BROKER_OUTAGE_RESERVATION_MS+1;
  const now=change==='新票也已过期'?renewedAt+BROKER_OUTAGE_RESERVATION_MS+1:at+3;
  const finish=delayedExit(home,{observedAt:at,now});
  if(change==='新票也已过期'){
    const renewed=await brokerOutageNotice(home,claude,{now:renewedAt,admit:false},alive);
    assert.ok(renewed?.wake&&renewed.id!==first.id);
  }else if(change==='主动退票'){
    releaseBrokerOutageClaim(home,claude,first.id,'reserved',at+1);
  }else{
    assert.ok(claimBrokerOutageEnqueue(home,claude,first.id,at+1));
    if(change==='正文已准入')assert.ok((await brokerOutageNotice(home,claude,{now:at+2,noticeId:first.id},alive))?.wake);
  }
  const before=brokerOutageState(home)!.claim;
  const result=await finish();
  if(change==='同票入队'){
    assert.equal(result?.wake,true);
    assert.equal(await brokerOutageNotice(home,claude,{now:now+1,noticeId:first.id},alive),undefined);
  }else{
    assert.notEqual(result?.wake,true);
    assert.deepEqual(brokerOutageState(home)!.claim,before);
    const fresh=await brokerOutageNotice(home,codex,{now:now+1},alive);
    assert.equal(fresh?.wake===true,change!=='正文已准入');
  }
});

for(const interrupted of [false,true])for(const skew of [5000,5001])
test('逆序心跳只在超过时钟容差后重置原探测的时间上界，间隔 '+skew+' 毫秒，中断 '+interrupted,async t=>{
  const home=fixture(t),at=await qualify(home);
  assert.ok((await brokerOutageNotice(home,claude,{now:at,admit:false},alive))?.wake);
  const finish=delayedExit(home,{observedAt:at+1,now:at+skew+2});
  observeBrokerReachable(home,at+skew);
  if(interrupted)observeBrokerReachable(home,at+skew+1,false);
  observeBrokerReachable(home,at);
  if(skew>5000){
    assert.equal((await finish())?.wake,true);
    return;
  }
  const before=brokerOutageState(home);
  if(interrupted)assert.equal(before?.healthySince,undefined);
  assert.equal(await finish(),undefined);
  assert.deepEqual(brokerOutageState(home),before);
  assert.equal((await brokerOutageNotice(home,codex,{now:at+skew+3},async()=>['dead']))?.wake,true);
});

for(const change of ['再次断线','心跳中断','新事故'])
test('心跳后即使再次故障也不能使用心跳前的退出探测：'+change,async t=>{
  const home=fixture(t),at=await qualify(home);
  const first=(await brokerOutageNotice(home,claude,{now:at,admit:false},alive))!;
  const now=at+3+(change==='新事故'?BROKER_OUTAGE_STABLE_MS+BROKER_OUTAGE_DELAY_MS:0);
  const finish=delayedExit(home,{observedAt:at,now});
  observeBrokerReachable(home,at+1);
  if(change==='新事故'){
    await qualify(home,stable(home,at+1)+1);
    assert.notEqual(brokerOutageState(home)!.epoch,first.epoch);
  }else if(change==='心跳中断')observeBrokerReachable(home,at+2,false);
  else assert.equal((await brokerOutageNotice(home,claude,{now:at+2,admit:false},alive))?.id,first.id);
  const before=brokerOutageState(home);
  assert.equal(await finish(),undefined);
  assert.deepEqual(brokerOutageState(home),before);
  assert.ok((await brokerOutageNotice(home,codex,{now:now+1},async()=>['dead']))?.wake);
});

test('房间恢复只随原收件窗口附加一次，未取正文、换代和其他窗口都没有恢复通知',async t=>{
  const home=fixture(t),at=await qualify(home),unread=actor('claude','丙',104);
  const owner=(await brokerOutageNotice(home,codex,{now:at},alive))!;
  const passive=(await brokerOutageNotice(home,claude,{now:at,admit:false},alive))!;
  assert.equal(passive.wake,false);
  assert.equal((await brokerOutageNotice(home,claude,{now:at,noticeId:passive.id},alive))?.wake,false);
  assert.equal((await brokerOutageNotice(home,unread,{now:at,admit:false},alive))?.wake,false);
  observeBrokerReachable(home,at+1);
  const now=stable(home,at+1);
  for(const who of [unread,pair,{...claude,roomScope:'换绑'},{...codex,roomScope:'重新加入'}])
    assert.equal(brokerRecoveryNotice(home,who,{now}),undefined);
  for(const who of [claude,codex]){
    const signal=brokerRecoveryNotice(home,who,{now,admit:false})!;
    assert.equal(signal.epoch,owner.epoch);assert.equal(noticeSignal(signal).tier,3);assert.equal(signal.wake,false);
    assert.equal(brokerRecoveryNotice(home,who,{now,noticeId:owner.id}),undefined);
    const body=brokerRecoveryNotice(home,who,{now,noticeId:signal.id});
    assert.equal(body?.phase,'recovery');assert.equal(body?.wake,false);assert.equal(body?.tier,3);
    assert.equal(brokerRecoveryNotice(home,who,{now}),undefined);
  }
  assert.equal(await brokerOutageNotice(home,pair,{now,noticeId:owner.id},alive),undefined);
  assert.equal(brokerOutageState(home)?.closedAt,now);
});
