import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  clearReloadCommand,expireReload,modReloadNeedsRecovery,modStaleNotice,reconcileReload,recordReloadAttempt,
  reloadAction,reloadBlocked,reloadCommand,reloadCommandPending,reloadOutcome,reloadStatusView,
  MOD_RELOAD_SETTLE_MS,MOD_RELOAD_STABLE_MS,type ReloadSource,type ReloadUpdate,
} from '../integration/mod/mod-reload.js';
import {holdReloadClock,observeReloadEligibility,type ModReloadRecord} from '../integration/mod/mod-reload-ledger.js';

const id='c',target='a'.repeat(16),next='b'.repeat(16),since=1_000_000,now=since+MOD_RELOAD_STABLE_MS,due=now+MOD_RELOAD_SETTLE_MS;
const source:ReloadSource={sessionId:'session',pid:10,procStart:'start',bindingEpoch:'binding',epoch:'epoch'};
const peer={id,owner:'user',sessionId:'session',state:'ready'} as const;
const scope=JSON.stringify([JSON.stringify(['session','binding','epoch',10,'start']),'old','revision','target',since]);
const evidence={scope,since},other={scope:'新代次',since},stale={code:'reload_attempt_stale'};
function unknowns({progress}:ModReloadRecord){
  assert.ok(progress&&progress.kind!=='waiting');
  return progress.unknowns;
}

function ledger(){
  const values=new Map<string,unknown>();
  const store={
    setting:<T>(key:string)=>values.get(key) as T|undefined,
    setSetting:(key:string,value:unknown)=>{if(value===null)values.delete(key);else values.set(key,value);},
  };
  const raw=()=>store.setting<ModReloadRecord>('modReload:'+id)!;
  const offer=reloadAction(store,id,evidence,target,now)!;
  const report=(update?:ReloadUpdate,at=now,native=source)=>recordReloadAttempt(store,id,offer.attemptId,target,evidence,at,update,native);
  const reserve=(completed_at=now,at=now)=>{
    const grant=report({kind:'reserve',completed_at,lease_protocol:1},at);
    assert.ok(grant.recorded&&grant.leaseId);
    assert.equal(grant.expiresAt,at+MOD_RELOAD_SETTLE_MS);
    return{lease_id:grant.leaseId,completed_at};
  };
  return{store,raw,offer,report,reserve};
}

test('新心跳已落盘但观察回调尚未执行时，标记写入只结算中断前后的有效时间',()=>{
  const {store,raw}=ledger(),start=now+1;
  observeReloadEligibility(store,id,raw(),start,evidence,0,false,{turnId:'clean',completedAt:start});
  const resume=start+240_000;
  store.setSetting('integration:'+id,{modSeenAt:resume,modContinuousSince:resume,modPreviousUntil:start+120_000});
  holdReloadClock(store,id,resume+5000,resume+8000);
  assert.equal(raw().eligibility?.elapsed,125_000);
  assert.equal(raw().eligibility?.openAt,resume+8000);
});

test('租约只允许一次执行，原命令归还后仍可在期限内补报结果',()=>{
  const {store,raw,offer,report,reserve}=ledger();
  assert.equal(offer.leaseProtocol,1);
  const lease=reserve(),invoke={kind:'invoke' as const,...lease};
  assert.equal(reloadBlocked(store,id,now),true);
  assert.equal(reloadCommand(store,id),undefined);
  assert.throws(()=>report({kind:'executed',...lease}),stale);
  assert.throws(()=>report({kind:'deferred',completed_at:now}),stale);
  assert.throws(()=>report({...invoke,lease_id:'其他租约'}),stale);
  assert.throws(()=>report({...invoke,completed_at:now+1}),stale);
  assert.throws(()=>report(invoke,now,{...source,procStart:'复用进程号'}),stale);
  assert.throws(()=>recordReloadAttempt(store,id,offer.attemptId,target,undefined,now,invoke,source),stale);
  report(invoke);
  assert.throws(()=>report(invoke),stale);
  assert.equal(reloadCommandPending(store,id,due-1),undefined);
  report({kind:'returned',...lease});
  assert.equal(reloadCommand(store,id),undefined);
  assert.throws(()=>report(invoke),stale,'归还不能复用执行许可');
  assert.equal(reloadBlocked(store,id,due-1),true);
  report({kind:'executed',...lease},due-1);
  const saved=raw();
  report({kind:'executed',...lease},due+1);
  assert.equal(raw(),saved);
  assert.equal(reloadOutcome(store,id,target)?.kind,'executed');
  assert.equal(reloadBlocked(store,id,due),false);
  const verifyAt=due-1+MOD_RELOAD_SETTLE_MS;
  const status=(at:number,state:'ready'|'busy'='ready')=>reloadStatusView(store,{...peer,state},evidence,target,false,at).integrationReloadOutcome!;
  assert.equal(status(verifyAt-1).human_message,undefined);
  assert.equal(status(verifyAt,'busy').model_message,undefined);
  assert.match(status(verifyAt).model_message!,/nxbridge update/);
});

test('重载领取撤下旧阻塞原因，最终核验仍可在同一边界报告新阻塞',()=>{
  const {store,raw,report,reserve}=ledger();
  const at=now+300_000;
  const copy=()=>reloadStatusView(store,peer,evidence,target,false,at).integrationReloadOutcome!.human_message!;
  report({kind:'blocked',blocker:'subagent',completed_at:now});
  const first=reserve();
  report({kind:'deferred',blocker:'workflow',...first});
  assert.equal(raw().blocked?.kind,'workflow');assert.equal(copy(),undefined);
  assert.equal(raw().blocked?.turns,1);
  report({kind:'blocked',blocker:'teammate',completed_at:now+1});
  const second=reserve(now+1);
  report({kind:'deferred',...second});
  assert.ok(raw().blocked?.cleared);assert.equal(copy(),undefined);
  assert.equal(raw().blocked?.turns,2);
  assert.equal(unknowns(raw()),0);
  assert.throws(()=>report({kind:'invoke',...second}),stale);
  assert.throws(()=>reserve(now+1),stale);
});

test('第三次领取仍可确认执行，刚好逾期时只计一次未知且无须第四个边界',()=>{
  for(const expires of [false,true]){
    const {store,report,reserve,raw}=ledger();
    for(const at of [now-2,now-1]){
      const lease=reserve(at);
      report({kind:'invoke',...lease});report({kind:'unknown',...lease});
    }
    const third=reserve(),saved=raw();
    assert.equal(raw().progress?.kind,'reserved');
    assert.equal(unknowns(raw()),2);
    if(!expires){
      report({kind:'invoke',...third},due-1);
      report({kind:'executed',...third},due-1);
      assert.equal(reloadOutcome(store,id,target)?.kind,'executed');
      continue;
    }
    assert.equal(reloadBlocked(store,id,due-1),true);
    assert.equal(reloadBlocked(store,id,due),false);
    assert.equal(reloadOutcome(store,id,target,evidence,due)?.kind,'unconfirmed_limit');
    assert.equal(raw(),saved,'只读查询不得替巡检落盘');
    expireReload(store,id,due);
    const settled=raw();
    expireReload(store,id,due+1000);
    assert.equal(raw(),settled);
    assert.equal(unknowns(settled),3);
    assert.throws(()=>report({kind:'invoke',...third},due),stale);
    assert.equal(reloadAction(store,id,evidence,target,due),undefined);
    assert.equal(modReloadNeedsRecovery(store,id,evidence,target,due),true);
  }
});

test('换目标或加载新版都不能解除上一条物理命令，过期回报只能归还本次命令',t=>{
  t.mock.timers.enable({apis:['Date'],now});
  const {store,offer,raw,reserve,report}=ledger(),lease=reserve();
  report({kind:'invoke',...lease},now+50);
  const address={targetRevision:target,attemptId:offer.attemptId,completedAt:now,leaseId:lease.lease_id};
  assert.deepEqual(reloadStatusView(store,peer,undefined,next,false),{integrationReloadCommand:address});
  assert.equal(reloadAction(store,id,other,next,now+100),undefined);
  t.mock.timers.tick(MOD_RELOAD_SETTLE_MS);
  reconcileReload(store,id,other,next,due);
  assert.equal(reloadCommandPending(store,id,due)?.at,now+50);
  assert.equal(modReloadNeedsRecovery(store,id,other,next,due),false);
  assert.equal(reloadStatusView(store,peer,other,next,true).integrationAction,undefined);
  assert.equal(modStaleNotice(store,peer,since,next,due+300_000,other.scope),undefined);
  const command=reloadCommand(store,id)!,receipt={kind:'executed' as const,...lease};
  for(const field of ['epoch','bindingEpoch','procStart','sessionId']){
    assert.throws(()=>recordReloadAttempt(store,id,offer.attemptId,target,undefined,due,receipt,{...source,[field]:'其他'}),stale);
  }
  const settled=raw().progress;
  recordReloadAttempt(store,id,offer.attemptId,target,undefined,due,receipt,source);
  assert.equal(raw().progress,settled);
  assert.equal(reloadBlocked(store,id,due),false);
  const fresh=reloadAction(store,id,other,next,due)!;
  assert.notEqual(fresh.attemptId,offer.attemptId);
  recordReloadAttempt(store,id,fresh.attemptId,next,other,due,{kind:'reserve',completed_at:now},source);
  assert.equal(clearReloadCommand(store,id,command,due),false);
  assert.equal(reloadCommand(store,id)?.attemptId,fresh.attemptId);
});

test('旧预约在最后一毫秒接管，原计数只扣一次，原生来源与执行时刻保持不变',()=>{
  for(const n of [1,2,3]){
    const {raw,store,report}=ledger();
    const old={...raw(),progress:{kind:'reserved',completedAt:now,at:now,unknowns:n,force:true,retryTrigger:'turn'}};
    store.setSetting('modReload:'+id,old);
    assert.equal(reloadBlocked(store,id,due),true);
    assert.equal(raw(),old,'状态投影不改旧数据');
    expireReload(store,id,due-1);
    const migrated=raw();
    assert.deepEqual(reloadCommand(store,id)?.source,source);
    assert.equal(unknowns(migrated),n-1);
    expireReload(store,id,due-1);
    assert.equal(raw(),migrated);
    report({kind:'executed',completed_at:now},due-1);
    assert.equal(reloadOutcome(store,id,target)?.kind,'executed');
    assert.equal(reloadCommand(store,id),undefined);
    store.setSetting('modReload:'+id,old);
    expireReload(store,id,due);
    const command=reloadCommandPending(store,id,due)!;
    assert.equal(command.legacy,true);assert.equal(command.at,now);
    assert.equal(unknowns(raw()),n);
    assert.equal(reloadOutcome(store,id,target)?.kind,n===3?'unconfirmed_limit':'unknown');
    assert.equal(clearReloadCommand(store,id,command,due),true);
    const action=reloadAction(store,id,evidence,target,due);
    if(n===3)assert.equal(action,undefined);
    else{
      assert.equal(action?.completedAfter,now);assert.equal(action?.force,true);assert.equal(action?.retryTrigger,'turn');
    }
  }
});

test('同一目标换代隔离旧预报，无新边界的自有后台独立计时，状态读取不延长期限',()=>{
  for(const outcome of ['waiting','legacy','unknown','executed','unavailable'] as const){
    const {store,report,reserve}=ledger();
    if(outcome==='legacy')report();
    else if(outcome==='waiting')report({kind:'waiting'});
    else{
      const lease=reserve();
      report({kind:'invoke',...lease});
      report({kind:outcome,...lease});
    }
    const threshold=outcome==='waiting'?since+MOD_RELOAD_SETTLE_MS:due;
    assert.equal(modReloadNeedsRecovery(store,id,evidence,target,threshold-1),outcome==='unavailable');
    assert.equal(modReloadNeedsRecovery(store,id,evidence,target,threshold),true);
    assert.equal(modReloadNeedsRecovery(store,id,undefined,target,threshold),false);
    assert.equal(modStaleNotice(store,peer,since,target,due,other.scope),undefined);
    assert.equal(reloadOutcome(store,id,target,other),undefined);
    assert.ok(reloadAction(store,id,other,target,due));
    reconcileReload(store,id,evidence,target,due);
    assert.equal(store.setting('modReload:'+id),undefined);
  }
});
