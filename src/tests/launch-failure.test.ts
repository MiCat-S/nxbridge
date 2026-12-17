import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './support/broker-fixture.js';
import { returnUnstarted,windowRequest } from './support/takeover-controller.js';
import {BridgeError} from '../shared/errors.js';
import { formatStatus } from '../integration/mcp/presentation.js';

test('后台启动失败可见且保留未提交消息，普通泵不重复启动，明确重试恢复原配对',async t=>{
  const f=fixture(t,{implicit:'on-demand',partnerProfiles:{codex:{source:'host'}}});f.store.deactivate(f.x.id);f.store.updatePeer(f.x.id,{state:'offline'});
  let launches=0;const create=f.codex.create.bind(f.codex);f.codex.create=async()=>{launches++;throw new BridgeError('launch_owner_unverified','启动父链仍有两个独立候选');};
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'failed-launch'},sent=f.broker.send({actor,message:'不得重放的任务'}),pair=f.store.pairFor(f.c.id)!;
  await f.broker.pump();const failed=f.store.peer(pair.codex);assert.equal(launches,1);assert.ok(failed.launchFailure);assert.equal(failed.state,'offline');
  assert.equal(f.store.message(sent.message_id).state,'accepted');assert.equal(f.codex.delivered.length,0);
  const status=f.broker.status(actor) as any;assert.match(formatStatus(status),/启动失败.*启动父链.*自定义启动命令.*nxbridge open codex/s);
  assert.doesNotMatch(formatStatus(status),/启动失败：启动失败|。。/);
  const command='nxbridge open codex --member '+failed.id;
  assert.equal(formatStatus(status).split(command).length,2);
  assert.equal(status.partner.takeover_ready,false);
  f.store.setPaused(true,pair.id);
  assert.doesNotMatch(formatStatus(f.broker.status(actor)),/nxbridge open/);
  f.store.setPaused(false,pair.id);
  const reason=status.problems.find((p:{en:string})=>p.en.includes('process owner could not be verified'))?.en;
  assert.match(reason,/custom command starts a single host.*Messages are saved.*nxbridge open codex --member/);
  assert.doesNotMatch(reason,/启动父链仍有两个独立候选/);
  await f.broker.pump();assert.equal(launches,1);
  assert.match(f.broker.pairAnomalies.issues(failed.id).find(issue=>issue.kind==='launch_failed')!.message,/后台 Codex 启动失败/);
  for(const code of ['unknown_launch_result','process_identity_unknown','launch_probe_unavailable','foreground_active',undefined]){
    f.store.updatePeer(failed.id,{launchFailure:{...failed.launchFailure,code}});
    const blocked=f.broker.status(actor) as any;
    assert.equal(blocked.partner.launch_retry_ready,undefined);
    assert.doesNotMatch(formatStatus(blocked),/nxbridge open/);
  }
  f.store.updatePeer(failed.id,{launchFailure:failed.launchFailure});
  f.codex.create=create;
  const opened=await f.broker.dispatch('open',{host:'codex',actor,...await windowRequest()}) as {leaseId:string};
  await returnUnstarted(f.broker,f.store.peer(failed.id),opened.leaseId);
  await f.broker.pump();
  assert.equal(f.store.peer(failed.id).launchFailure,undefined);assert.equal(f.store.pairFor(f.c.id)!.id,pair.id);assert.equal(f.codex.woken.length,1);
  assert.doesNotMatch(formatStatus(f.broker.status(actor)),/启动失败|处理后请在独立终端/);
  assert.equal(f.codex.delivered[0]?.id,sent.message_id);assert.equal(f.store.message(sent.message_id).state,'contextObserved');
});

test('首次创建已提交但结果不明时，不把启动失败当作可直接重试',async t=>{
  const f=fixture(t,{implicit:'on-demand',partnerProfiles:{codex:{source:'host'}}});
  f.store.deactivate(f.x.id);f.store.updatePeer(f.x.id,{state:'offline'});
  let submits=0;
  f.codex.create=async(_peer,_requester,_guard,_permission,submit)=>{
    await submit!();submits++;
    throw new BridgeError('launch_owner_unverified','已提交后失联');
  };
  const actor={host:'claude' as const,sessionId:'c',callId:'unknown-launch'};
  const sent=f.broker.send({actor,message:'原任务'});
  await f.broker.pump();await f.broker.pump();
  const status=f.broker.status(actor) as any;
  assert.equal(submits,1);assert.equal(f.store.message(sent.message_id).state,'accepted');
  assert.ok(status.partner.launchFailure);assert.equal(status.partner.launch_retry_ready,undefined);
  assert.doesNotMatch(formatStatus(status),/nxbridge open/);
});
