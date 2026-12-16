import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Broker, type Adapters } from '../broker/coordinator.js';
import { DeliveryHealth } from '../broker/health/delivery.js';
import { pairChangeKey, type PairChange } from '../broker/pairing/pair-changes.js';
import { configurationStatus, writeConfiguration } from '../config/configuration.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { readT3ThreadCompletion, t3ThreadCompletion } from '../hosts/t3-code.js';
import { nativeT3ThreadId } from '../shared/t3-thread.js';
import { Store } from '../storage/store.js';
import { fixture, lifecycle } from './support/broker-fixture.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import { temporary, temporaryDirectory } from './support/temporary.js';

const interval = 30 * 60 * 1000;
const configKey = 'collaboration.t3_auto_unpair';

function monitor(t: TestContext, broker: Broker, read: typeof readT3ThreadCompletion) {
  const observer = broker.t3AutoUnpair as unknown as {read: typeof readT3ThreadCompletion; now: () => number};
  let now = 1000;
  t.mock.method(observer, 'now', () => now);
  const probe = t.mock.method(observer, 'read', read);
  return {calls: () => probe.mock.calls.map(call => call.arguments[0]), advance: (ms = interval) => { now += ms; }};
}

function t3Fixture(t: TestContext, enabled = true) {
  const f = fixture(t, {t3AutoUnpair: enabled});
  const t3 = f.store.register(registration('claude', 'c', {t3ThreadId: 't3-main', endpoint: f.store.endpoint(f.c.id)!}));
  return {...f, c: t3, pair: f.store.pair(t3.id, f.x.id)};
}

test('仅从桌面 CLI 的根窗口环境取得 T3 ID，CLI 输出必须核对会话 ID 和布尔状态', () => {
  const launcher = path.join(homedir(), '.t3', 'bin', process.platform === 'win32' ? 't3.cmd' : 't3');
  assert.equal(nativeT3ThreadId({T3CODE_CLI_PATH: launcher, T3CODE_THREAD_ID: 't3-main'}), 't3-main');
  const childId = 'thread:subagent:example';
  assert.equal(nativeT3ThreadId({T3CODE_CLI_PATH: launcher, T3CODE_THREAD_ID: childId}), childId);
  assert.equal(nativeT3ThreadId({T3CODE_THREAD_ID: 't3-main'}), undefined);
  assert.equal(nativeT3ThreadId({T3CODE_CLI_PATH: path.join(path.dirname(launcher), 'other'), T3CODE_THREAD_ID: 't3-main'}), undefined);
  assert.equal(nativeT3ThreadId({T3CODE_CLI_PATH: launcher, T3CODE_HOME: path.join(homedir(), 'other-t3'), T3CODE_THREAD_ID: 't3-main'}), undefined);
  assert.equal(nativeT3ThreadId({T3CODE_CLI_PATH: launcher, T3CODE_THREAD_ID: '--help'}), undefined);
  const raw = (record: object) => JSON.stringify({thread: {threadId: 't3-main', relationshipToParent: null, ...record}});
  assert.equal(t3ThreadCompletion(raw({archived: true, settled: false}), 't3-main'), 'archived');
  assert.equal(t3ThreadCompletion(raw({archived: false, settled: true}), 't3-main'), 'settled');
  for (const response of ['server offline', raw({archived: true}), raw({archived: true, settled: false, threadId: 'wrong'}),
    raw({archived: false, settled: 'true'}), raw({archived: false, settled: false}),
    raw({archived: false, settled: true, relationshipToParent: undefined})]) {
    assert.equal(t3ThreadCompletion(response, 't3-main'), undefined);
  }
  const child = {threadId: childId, relationshipToParent: 'subagent', settled: true};
  assert.equal(t3ThreadCompletion(raw({...child, archived: false}), childId), undefined);
  assert.equal(t3ThreadCompletion(raw({...child, archived: true}), childId), 'archived');
});

test('调用标准位置的桌面启动器，路径可含空格，只提交指定会话的只读查询', async t => {
  const home = temporary(t), desktop = path.join(home, 'T3 Desktop'), bin = path.join(desktop, 'bin');
  const threadId = 'thread:example:fixture';
  const args = `thread show ${threadId} --json --messages 0`;
  const result = JSON.stringify({thread: {threadId, relationshipToParent:null, archived:false, settled:true}});
  const windows = process.platform === 'win32';
  mkdirSync(bin, {recursive:true});
  const script = windows
    ? `@echo off\r\nif not "%*"=="${args}" exit /b 1\r\necho ${result}\r\n`
    : `#!/bin/sh\n[ "$*" = '${args}' ] || exit 1\nprintf '%s\\n' '${result}'\n`;
  writeFileSync(path.join(bin, windows ? 't3.cmd' : 't3'), script, {mode:0o755});
  assert.equal(await readT3ThreadCompletion(threadId, home, desktop), 'settled');
  assert.equal(await readT3ThreadCompletion('t3-missing', home, desktop), undefined);
});

test('默认关闭，启用后每 30 分钟核对一次，当前未完成或读取失败时保留配对', async t => {
  const {broker, store, c, pair} = t3Fixture(t, false);
  const entry = () => configurationStatus(broker.home).entries.find(field => field.key === configKey);
  assert.equal(entry()?.value, false);
  assert.equal(entry()?.safe, false);
  let result: Awaited<ReturnType<typeof readT3ThreadCompletion>>;
  const poll = monitor(t, broker, async () => result);
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  assert.equal(store.pairFor(c.id)?.id, pair.id);

  writeConfiguration(broker.home, [{key: configKey, value: true}], 'terminal');
  await broker.pump();
  await broker.t3AutoUnpair.sweep();
  assert.equal(entry()?.value, true);
  assert.deepEqual(poll.calls(), ['t3-main']);
  assert.equal(store.pairFor(c.id)?.id, pair.id);
  poll.advance(interval - 1);
  await broker.t3AutoUnpair.sweep();
  assert.equal(poll.calls().length, 1);
  poll.advance(1);
  result = 'settled';
  await broker.t3AutoUnpair.sweep();
  assert.equal(poll.calls().length, 2);
  assert.equal(store.pairById(pair.id)?.archived, true);
});

test('一轮顺序处理多个 T3 配对，只回收 nxbridge 自己的后台并保留历史', async t => {
  const {broker, store, c, x, codex, claude, pair} = t3Fixture(t);
  store.updatePeer(x.id, {owner: 'nxbridge'});
  const history = store.accept(pair, c, '已处理的消息', 'history');
  store.transition(history.id, 'contextObserved', 'native receipt');
  const extra = store.register(registration('claude', 'extra', {
    t3ThreadId: 't3-extra', endpoint: {...store.endpoint(c.id)!, epoch: 'extra', procStart: 'extra'},
  }));
  const extraPartner = store.register(registration('codex', 'extra-partner'));
  const otherPair = store.pair(extra.id, extraPartner.id);
  const plain = store.register(registration('claude', 'plain'));
  const plainPartner = store.register(registration('codex', 'plain-partner'));
  const plainPair = store.pair(plain.id, plainPartner.id);

  let inProgress = 0;
  const poll = monitor(t, broker, async threadId => {
    assert.equal(inProgress++, 0);
    await Promise.resolve();
    inProgress--;
    return threadId === 't3-main' ? 'archived' : 'settled';
  });
  await Promise.all([broker.t3AutoUnpair.sweep(), broker.t3AutoUnpair.sweep()]);
  await lifecycle(broker).waitForRelease(x.id);
  assert.deepEqual(poll.calls(), ['t3-main', 't3-extra']);
  assert.equal(store.pairById(pair.id)?.archived, true);
  assert.equal(store.pairById(otherPair.id)?.archived, true);
  assert.equal(store.pairFor(plain.id)?.id, plainPair.id);
  assert.ok(codex.runtimeReleased);
  assert.deepEqual(claude.released, []);
  assert.ok(store.endpoint(extraPartner.id)?.active);
  assert.equal(store.message(history.id).body, '已处理的消息');
  const notice = store.setting<PairChange>(pairChangeKey(c.id));
  assert.equal(notice?.wake, false);
  assert.match(notice?.message ?? '', /ended an earlier pairing.*this T3 Code thread was archived/);
  assert.doesNotMatch(notice?.message ?? '', /no longer paired/);
  assert.equal(store.events().filter(event => event.type === 'pair.t3_auto_unpaired').length, 2);
});

test('忙碌、待投递消息、待回复消息和挂起问答结束前保留配对', async t => {
  const {broker, store, c, x, pair} = t3Fixture(t);
  const poll = monitor(t, broker, async () => 'archived');
  const stays = async () => {
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.pairFor(c.id)?.id, pair.id);
    assert.deepEqual(poll.calls(), []);
    poll.advance();
  };
  store.updatePeer(x.id, {state: 'busy'});
  await stays();
  const endpoint = store.endpoint(x.id)!;
  store.updatePeer(x.id, {owner: 'nxbridge', state: 'offline'});
  store.deactivate(x.id);
  await stays();
  store.saveEndpoint(endpoint);
  store.updatePeer(x.id, {owner: 'user', state: 'ready'});
  const message = store.accept(pair, c, '请回复', 'task', undefined, undefined, undefined, true);
  await stays();
  store.transition(message.id, 'contextObserved', 'native receipt');
  await stays();
  store.transition(message.id, 'responded');
  const created = broker.questions.create(pair, x, {host:'codex', sessionId:'x', callId:'question'}, {
    questions: [{id:'q', header:'问题', question:'是否继续？'}],
  });
  const question = store.question(String(created.request_id));
  store.transition(question.messageId, 'contextObserved', 'native receipt');
  await stays();
  broker.questions.cancel(x, question.id);
  for (const result of store.pending()) store.transition(result.id, 'contextObserved', 'native receipt');
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.pairById(pair.id)?.archived, true);
});

test('T3 查询返回时重新核对工作、配置和原生窗口，旧结果不会解除配对', async t => {
  const {broker, store, c, x, pair} = t3Fixture(t);
  const clearWork = () => {
    for (const message of store.pending()) store.transition(message.id, 'contextObserved', 'native receipt');
  };
  let race = () => { store.accept(pair, c, 'query in flight', 'new-message'); };
  const poll = monitor(t, broker, async () => { await Promise.resolve(); race(); return 'archived'; });
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.pairFor(x.id)?.id, pair.id);
  clearWork();
  poll.advance();
  race = () => { broker.config.t3AutoUnpair = false; };
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.pairFor(x.id)?.id, pair.id);
  await broker.t3AutoUnpair.sweep();
  broker.config.t3AutoUnpair = true;
  race = () => { store.register(registration('claude', 'different-thread', {endpoint:store.endpoint(c.id)!, contextStart:true})); };
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.pairFor(x.id)?.id, pair.id);
  assert.equal(store.peer(c.id).t3ThreadId, undefined);
  assert.deepEqual(poll.calls(), ['t3-main', 't3-main', 't3-main']);
});

for (const kind of ['pair', 'room'] as const) test(`协调器重启后仍可识别已关闭的 T3 用户窗口（${kind}）`, async t => {
  const tmp = temporaryDirectory(), home = tmp.directory, file = path.join(home, 'nxbridge.db');
  let store = new Store(file);
  let broker: Broker | undefined;
  t.after(async () => { await broker?.stop(); store.close(); await tmp.cleanup(); });
  const input = registration('codex', 'foreground', {t3ThreadId: 't3-codex', endpoint: {
    mode: 'embedded', processKind: 'foreground', address: '', epoch: 'foreground', pid: process.pid, procStart: 'test', configHome: home,
  }});
  const codex = store.register(input), claude = store.register(registration('claude', 'partner'));
  const cooperation = kind === 'pair' ? store.pair(claude.id, codex.id) : store.rooms.create([claude.id, codex.id]);
  store.endContext({host: 'codex', sessionId: 'foreground', callId: 'exit'});
  store.deactivate(codex.id);
  store.updatePeer(codex.id, {state:'offline'});
  store.close();

  store = new Store(file);
  broker = new Broker(store, {...DEFAULT_CONFIG, t3AutoUnpair:true}, {claude:new FakeAdapter(), codex:new FakeAdapter()} as unknown as Adapters, home);
  broker.enableRooms();
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-codex']);
  assert.equal(store.peer(codex.id).t3ThreadId, 't3-codex');
  assert.equal(store.cooperationFor(codex.id), undefined);
  assert.equal(store.rooms.room(cooperation.id)?.archived, kind === 'pair');
});

function t3RoomFixture(t: TestContext, host: 'claude' | 'codex' = 'claude') {
  const f = fixture(t, {t3AutoUnpair: true});
  f.broker.enableRooms();
  const original = host === 'claude' ? f.c : f.x;
  const endpoint = {...f.store.endpoint(original.id)!, configHome: f.broker.home, ...(host === 'codex'
    ? {mode: 'embedded' as const, processKind: 'foreground' as const, address: ''} : {})};
  const source = f.store.register(registration(host, original.sessionId!, {t3ThreadId: 't3-room', endpoint}));
  const partner = f.store.updatePeer(host === 'claude' ? f.x.id : f.c.id, {owner: 'nxbridge'});
  const agy = f.store.register(registration('agy', 'gemini', {endpoint: {
    mode: 'agy-acp', address: 'agy-test', epoch: 'agy-test', pid: null, procStart: null,
  }}));
  f.store.updatePeer(agy.id, {owner: 'nxbridge'});
  const room = f.store.rooms.create([source.id, partner.id, agy.id]);
  const send = (callId: string, replyRequired = false) => f.store.rooms.accept({
    roomId: room.id, senderId: source.id, expectedRevision: f.store.rooms.room(room.id)!.revision,
    callId, body: callId, addressees: [{peerId: partner.id, replyRequired}],
  });
  return {...f, source, partner, agy, room, send};
}

for (const host of ['claude', 'codex'] as const) {
  test(`T3 ${host} 用户窗口结束后归档空闲房间，回收托管后台并保留原文和用户窗口`, async t => {
    const {broker, store, source, partner, room, send, claude, codex} = t3RoomFixture(t, host);
    const accepted = send('房间已完成的任务');
    for (const copy of accepted.deliveries) store.rooms.transition(copy, 'contextObserved');
    const poll = monitor(t, broker, async () => 'archived');
    await broker.t3AutoUnpair.sweep();
    await lifecycle(broker).waitForRelease(partner.id);
    assert.deepEqual(poll.calls(), ['t3-room']);
    assert.equal(store.rooms.room(room.id)?.archived, true);
    assert.deepEqual(store.rooms.members(room.id), []);
    assert.ok(store.endpoint(source.id)?.active);
    assert.equal(store.rooms.message(accepted.message.id)?.body, '房间已完成的任务');
    if (host === 'claude') {
      assert.ok(codex.runtimeReleased);
      assert.deepEqual(claude.released, []);
    } else {
      assert.ok(claude.released.some(peer => peer.id === partner.id));
      assert.equal(codex.runtimeReleased, false);
    }
    const notice = store.setting<PairChange>(pairChangeKey(source.id));
    assert.equal(notice?.wake, false);
    assert.match(notice?.message ?? '', /T3 Code thread was archived.*archived the room/);
    assert.equal(store.events().filter(event => event.type === 'room.t3_auto_unpaired').length, 1);
    assert.equal(store.events().filter(event => event.type === 'room.roster').length, 1);
  });
}

test('房间还有其他用户窗口时只退出结束的 T3 成员，其余成员从房间通知入口收到原因', async t => {
  const {broker, store, source, partner, agy, room, codex} = t3RoomFixture(t);
  store.updatePeer(partner.id, {owner: 'user'});
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.cooperationFor(source.id), undefined);
  assert.equal(store.rooms.room(room.id)?.archived, false);
  assert.deepEqual(store.rooms.members(room.id).map(member => member.peerId), [partner.id, agy.id]);
  assert.equal(codex.runtimeReleased, false);
  assert.ok(store.endpoint(source.id)?.active);
  const departed = store.setting<PairChange>(pairChangeKey(source.id));
  assert.equal(departed?.wake, false);
  assert.match(departed?.message ?? '', /removed that member from the room/);
  const health = new DeliveryHealth(store);
  for (const peer of [partner, agy]) {
    const notice = health.peek(room.id, peer.id).find(item => item.kind === 'room:t3_auto_unpair');
    assert.equal(notice?.wake, false);
    assert.match(notice?.message ?? '', /claude "c" T3 Code thread was settled/);
  }
});

test('一轮内处理同房间多个结束的 T3 用户窗口，最后一人离开时归档', async t => {
  const {broker, store, source, partner, room} = t3RoomFixture(t);
  store.updatePeer(partner.id, {owner: 'user', t3ThreadId: 't3-second'});
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room', 't3-second']);
  assert.equal(store.cooperationFor(source.id), undefined);
  assert.equal(store.cooperationFor(partner.id), undefined);
  assert.equal(store.rooms.room(room.id)?.archived, true);
  assert.equal(store.events().filter(event => event.type === 'room.t3_auto_unpaired').length, 2);
});

test('房间忙碌、停用、暂停、消息尚未投递或等待答复时保留成员', async t => {
  const {broker, store, source, partner, room, send} = t3RoomFixture(t);
  const poll = monitor(t, broker, async () => 'archived');
  const stays = async () => {
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.cooperationFor(source.id)?.id, room.id);
    assert.deepEqual(poll.calls(), []);
    poll.advance();
  };
  store.updatePeer(partner.id, {state: 'busy'});
  await stays();
  store.updatePeer(partner.id, {state: 'paused'});
  await stays();
  store.updatePeer(partner.id, {state: 'ready'});
  store.updatePeer(source.id, {state: 'paused', pauseReason: 'interrupted'});
  store.updatePeer(source.id, {state: 'offline'});
  assert.equal(store.peer(source.id).state, 'offline');
  await stays();
  store.updatePeer(source.id, {state: 'ready'});
  store.updatePeer(partner.id, {state: 'ready', enabled: false});
  await stays();
  store.updatePeer(partner.id, {enabled: true});
  store.rooms.setPaused(room.id, true);
  await stays();
  store.rooms.setPaused(room.id, false);
  const accepted = send('需要答复', true);
  for (const copy of accepted.deliveries) if (copy.peerId !== partner.id) store.rooms.transition(copy, 'contextObserved');
  await stays();
  const copy = store.rooms.deliveryFor(accepted.message.id, partner.id)!;
  assert.equal(store.rooms.claim(copy, null), true);
  await stays();
  store.rooms.transition(copy, 'runtimeQueued');
  await stays();
  store.rooms.transition(copy, 'contextObserved');
  await stays();
  const reply = broker.enableRooms().send({actor: {host: partner.host, sessionId: partner.sessionId!, callId: 'reply'},
    to: source.id, message: '已完成', in_reply_to: accepted.message.id});
  for (const delivery of reply.deliveries) store.rooms.transition(delivery, 'contextObserved');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
});

for (const state of ['deferred', 'held'] as const) {
  test(`房间 ${state} 消息仍有待处理工作，T3 完成状态不会丢弃它`, async t => {
    const {broker, store, source, partner, room} = t3RoomFixture(t);
    store.deactivate(source.id);
    store.updatePeer(source.id, {state: 'offline'});
    const accepted = store.rooms.accept({roomId: room.id, senderId: source.id, expectedRevision: room.revision,
      callId: state, body: state, addressees: state === 'deferred' ? [] : [{peerId: partner.id, replyRequired: false}],
      ...(state === 'deferred' ? {topic: {id: 'deferred-topic'},
        deferredMembershipIds: [store.rooms.membership(room.id, partner.id)!.id]} : {}),
    });
    for (const copy of accepted.deliveries) {
      if (copy.peerId !== partner.id) { store.rooms.transition(copy, 'contextObserved'); continue; }
      if (state !== 'deferred') {
        assert.equal(store.rooms.claim(copy, null), true);
        store.rooms.transition(copy, state);
      }
    }
    const poll = monitor(t, broker, async () => 'settled');
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.cooperationFor(source.id)?.id, room.id);
    assert.deepEqual(poll.calls(), []);
  });
}

test('T3 窗口仍在线时，旧连接等待回执期间保留房间，超时转为历史记录后可以归档', async t => {
  const {broker, store, source, partner, room, send, codex} = t3RoomFixture(t);
  const sent = send('旧连接上尝试投递的任务');
  const copy = store.rooms.deliveryFor(sent.message.id, partner.id)!;
  for (const other of sent.deliveries) if (other.peerId !== partner.id) store.rooms.transition(other, 'contextObserved');
  assert.ok(store.rooms.claim(copy, 'previous'));
  store.rooms.recordClosedGeneration(copy.membershipId, partner.id, 'previous');
  const deadline = store.rooms.closedDeadline(copy.messageId, copy.membershipId)!;
  const poll = monitor(t, broker, async () => 'settled');
  store.rooms.expireClosedClaims(copy.membershipId, deadline - 1);
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.rooms.delivery(copy)?.state, 'sending');
  assert.deepEqual(poll.calls(), []);
  store.rooms.expireClosedClaims(copy.membershipId, deadline);
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
  assert.ok(store.endpoint(source.id)?.active);
  assert.equal(store.rooms.delivery(copy)?.state, 'unknown');
  assert.equal(codex.delivered.length, 0);
});

test('尚未转为历史记录的结果不明投递只在 T3 窗口离线时放行，查询中重新上线会保留房间', async t => {
  const {broker, store, source, partner, room, send, codex} = t3RoomFixture(t);
  const sent = send('已尝试交给 Codex', true);
  const copy = store.rooms.deliveryFor(sent.message.id, partner.id)!;
  assert.ok(store.rooms.claim(copy, null));
  store.rooms.transition(copy, 'unknown');
  for (const delivery of sent.deliveries) if (delivery.peerId !== partner.id) store.rooms.transition(delivery, 'contextObserved');
  let reopen = true;
  const poll = monitor(t, broker, async () => {
    if (reopen) store.updatePeer(source.id, {state: 'ready'});
    return 'settled';
  });
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  store.deactivate(source.id);
  store.updatePeer(source.id, {state: 'offline'});
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.equal(store.rooms.room(room.id)?.archived, false);
  reopen = false;
  store.updatePeer(source.id, {state: 'offline'});
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room', 't3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
  assert.equal(store.rooms.delivery(copy)?.state, 'unknown');
  assert.equal(codex.delivered.length, 0);
});

for (const host of ['agy', 'codex'] as const) {
  test(`T3 窗口仍在线且房间空闲时，关闭宿主 ${host} 不影响原有退出规则`, async t => {
    const {broker, store, source, room} = t3RoomFixture(t);
    broker.config.enabledHosts = {[host]: false};
    assert.equal(store.peer(source.id).state, 'ready');
    monitor(t, broker, async () => 'settled');
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.rooms.room(room.id)?.archived, true);
  });
}

for (const disabled of ['member', 'host'] as const) {
  test(`T3 离线后跳过停用的后台 Gemini 自己的队列和欠答，停用方式 ${disabled}`, async t => {
    const {broker, store, source, partner, agy, room} = t3RoomFixture(t);
    const sendTo = (peerId: string, callId: string) => {
      const accepted = store.rooms.accept({roomId: room.id, senderId: source.id, expectedRevision: room.revision,
        callId, body: callId, addressees: [{peerId, replyRequired: true}]});
      for (const delivery of accepted.deliveries) if (delivery.peerId !== peerId) store.rooms.transition(delivery, 'contextObserved');
      return store.rooms.deliveryFor(accepted.message.id, peerId)!;
    };
    const queued = sendTo(agy.id, '排队');
    store.rooms.transition(sendTo(agy.id, '等待 Gemini 回复'), 'contextObserved');
    assert.equal(store.rooms.replyDuties({owingMemberId: agy.id}).length, 1);
    if (disabled === 'member') store.updatePeer(agy.id, {enabled: false});
    else broker.config.enabledHosts = {agy: false};
    const poll = monitor(t, broker, async () => 'archived');
    const stays = async () => {
      await broker.t3AutoUnpair.sweep();
      assert.deepEqual(poll.calls(), []);
      assert.equal(store.rooms.room(room.id)?.archived, false);
      poll.advance();
    };
    await stays();
    store.deactivate(source.id);
    store.updatePeer(source.id, {state: 'offline'});
    store.updatePeer(agy.id, {owner: 'user'});
    await stays();
    store.updatePeer(agy.id, {owner: 'nxbridge', state: 'busy'});
    await stays();
    store.updatePeer(agy.id, {state: 'ready'});
    const endpoint = store.endpoint(agy.id)!;
    store.saveEndpoint({...endpoint, pid: process.pid});
    await stays();
    store.saveEndpoint(endpoint);
    const job = sendTo(partner.id, '等待 Codex 接收');
    await stays();
    store.rooms.transition(job, 'contextObserved');
    await stays();
    const reply = broker.enableRooms().send({actor: {host: partner.host, sessionId: partner.sessionId!, callId: 'reply'},
      to: source.id, message: '已完成', in_reply_to: job.messageId});
    await stays();
    for (const copy of reply.deliveries) store.rooms.transition(copy, 'contextObserved');
    await broker.t3AutoUnpair.sweep();
    assert.deepEqual(poll.calls(), ['t3-room']);
    assert.equal(store.rooms.room(room.id)?.archived, true);
    assert.equal(store.rooms.delivery(queued)?.eligibility, 'cancelled');
  });
}

test('T3 离线后仅放行已确认原进程退出的本窗口 Claude 队列，按每次投递的端点核对', async t => {
  const {broker, store, source, partner, room} = t3RoomFixture(t);
  const original = store.endpoint(source.id)!;
  const queued = store.rooms.accept({roomId: room.id, senderId: partner.id, expectedRevision: room.revision,
    callId: 'queued', body: '已排入原进程', addressees: [{peerId: source.id, replyRequired: false}]});
  const epoch = 'old-claude-inbox';
  for (const copy of queued.deliveries) {
    if (copy.peerId !== source.id) store.rooms.transition(copy, 'contextObserved');
    else {
      assert.ok(store.rooms.claim(copy, epoch));
      store.rooms.transition(copy, 'runtimeQueued');
    }
  }
  store.deactivate(source.id);
  store.updatePeer(source.id, {state: 'offline'});
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  const old = {...original, epoch, active: false, seenAt: original.seenAt - 1};
  store.saveEndpoint(old);
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  store.saveEndpoint({...old, pid: exited.pid});
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
});

for (const change of ['message', 'membership', 'session', 'config', 'roster'] as const) {
  test(`T3 查询返回期间房间 ${change} 已变化，旧结果保留当前成员`, async t => {
    const {broker, store, source, room, send} = t3RoomFixture(t);
    const poll = monitor(t, broker, async () => {
      await Promise.resolve();
      switch (change) {
        case 'message': send('查询期间的新任务'); break;
        case 'membership': store.rooms.leave(room.id, source.id); store.rooms.join(room.id, source.id); break;
        case 'session': store.register(registration(source.host, '新会话', {endpoint: store.endpoint(source.id)!, contextStart: true})); break;
        case 'config': broker.config.t3AutoUnpair = false; break;
        case 'roster': store.rooms.join(room.id, store.register(registration('claude', '新用户')).id); break;
      }
      return 'archived';
    });
    await broker.t3AutoUnpair.sweep();
    assert.deepEqual(poll.calls(), ['t3-room']);
    assert.equal(store.cooperationFor(source.id)?.id, room.id);
    assert.equal(store.rooms.room(room.id)?.archived, false);
  });
}

test('房间挂起问答已送达也保留成员，问答取消并结清结果后才处理 T3 完成状态', async t => {
  const {broker, store, source, partner, room} = t3RoomFixture(t);
  const created = broker.questions.create({room, respondentId: source.id}, partner,
    {host: partner.host, sessionId: partner.sessionId!, callId: 'room-question'}, {
      questions: [{id: 'one', header: '格式', question: '需要哪种格式？'}],
    });
  const question = store.question(String(created.request_id));
  for (const copy of store.rooms.deliveries(question.messageId)) store.rooms.transition(copy, 'contextObserved');
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  assert.equal(store.cooperationFor(source.id)?.id, room.id);
  broker.questions.cancel(partner, question.id);
  for (const copy of store.rooms.pendingGroup()) store.rooms.transition(copy, 'contextObserved');
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
});

test('房间问题等用户下一轮作答时保留成员，问题取消后才处理 T3 完成状态', async t => {
  const {broker, store, source, partner, room} = t3RoomFixture(t);
  const created = broker.questions.create({room, respondentId: source.id}, partner,
    {host: partner.host, sessionId: partner.sessionId!, callId: 'held-question'}, {
      questions: [{id: 'one', header: '格式', question: '需要哪种格式？'}],
    });
  const question = store.question(String(created.request_id));
  for (const copy of store.rooms.deliveries(question.messageId)) store.rooms.transition(copy, 'contextObserved');
  const poll = monitor(t, broker, async () => 'settled');
  store.saveQuestion({...question, status: 'needs_user', userRouting: {state: 'held', lease: 'held-lease',
    reason: 'user_window_unavailable', resumeOnHuman: Date.now()}});
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), []);
  assert.equal(store.cooperationFor(source.id)?.id, room.id);
  broker.questions.cancel(partner, question.id);
  for (const copy of store.rooms.pendingGroup()) store.rooms.transition(copy, 'contextObserved');
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
});

test('用户窗口里还有待确认的表单，或后台 Claude 正在更换时保留成员，失败记录不挡住处理', async t => {
  const {broker, store, source, partner, room} = t3RoomFixture(t, 'codex');
  const poll = monitor(t, broker, async () => 'settled');
  // The fixture enables rooms without installing room services; stand in only the open-form view for this sweep.
  const host = broker as unknown as {roomServices?: {nativeUser: {snapshot: (id: string) => unknown[]}}};
  host.roomServices = {nativeUser: {snapshot: id => id === source.id ? [{id: 'confirm-form'}] : []}};
  try { await broker.t3AutoUnpair.sweep(); } finally { host.roomServices = undefined; }
  assert.deepEqual(poll.calls(), []);
  for (const phase of ['confirm', 'approved', 'submitted', 'checking', 'waiting']) {
    store.setSetting('claudeReplacement:' + partner.id, {id: 'replacement', phase, at: Date.now(), old: partner.id, room: room.id});
    poll.advance();
    await broker.t3AutoUnpair.sweep();
    assert.deepEqual(poll.calls(), [], phase);
  }
  store.setSetting('claudeReplacement:' + partner.id, {id: 'replacement', phase: 'failed', at: Date.now(), old: partner.id, room: room.id});
  poll.advance();
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-room']);
  assert.equal(store.rooms.room(room.id)?.archived, true);
});

for (const continuing of [false, true]) for (const deferred of [false, true]) {
  test(`T3 完成后结清本窗口未读旁观消息，继续房间=${continuing}，延后旁观=${deferred}`, async t => {
    const {broker, store, source, partner, agy, room} = t3RoomFixture(t);
    if (continuing) store.updatePeer(partner.id, {owner: 'user'});
    store.deactivate(source.id);
    store.updatePeer(source.id, {state: 'offline'});
    const accepted = store.rooms.accept({roomId: room.id, senderId: partner.id, expectedRevision: room.revision,
      callId: 'background-conversation', body: '后台成员之间的讨论', addressees: [{peerId: agy.id, replyRequired: false}],
      ...(deferred ? {topic: {id: 'background-topic'},
        deferredMembershipIds: [store.rooms.membership(room.id, source.id)!.id]} : {}),
    });
    store.rooms.transition(store.rooms.deliveryFor(accepted.message.id, agy.id)!, 'contextObserved');
    const membership = store.rooms.membership(room.id, source.id)!;
    let result: Awaited<ReturnType<typeof readT3ThreadCompletion>>;
    const poll = monitor(t, broker, async () => result);
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.cooperationFor(source.id)?.id, room.id);
    assert.equal(store.rooms.delivery({messageId: accepted.message.id, membershipId: membership.id})?.eligibility,
      deferred ? 'deferred' : 'ready');
    result = 'settled';
    poll.advance();
    await broker.t3AutoUnpair.sweep();
    assert.deepEqual(poll.calls(), ['t3-room', 't3-room']);
    assert.equal(store.cooperationFor(source.id), undefined);
    assert.equal(store.rooms.room(room.id)?.archived, !continuing);
    assert.equal(store.rooms.delivery({messageId: accepted.message.id, membershipId: membership.id})?.eligibility, 'cancelled');
    assert.equal(store.rooms.message(accepted.message.id)?.body, '后台成员之间的讨论');
  });
}

for (const kind of ['addressed', 'reply', 'operator', 'broadcast', 'attempted', 'other-member'] as const) {
  test(`T3 的旁观消息例外保留 ${kind} 的待处理工作`, async t => {
    const {broker, store, source, partner, agy, room} = t3RoomFixture(t);
    const recipient = kind === 'other-member' ? agy : source;
    const accepted = store.rooms.accept({roomId: room.id, senderId: partner.id, expectedRevision: room.revision,
      callId: kind, body: kind, intent: kind === 'operator' ? 'operator' : 'message', broadcast: kind === 'broadcast',
      addressees: ['addressed', 'reply'].includes(kind) ? [{peerId: source.id, replyRequired: kind === 'reply'}] : [],
    });
    for (const copy of accepted.deliveries) {
      if (copy.peerId !== recipient.id) store.rooms.transition(copy, 'contextObserved');
      else if (kind === 'attempted') assert.equal(store.rooms.claim(copy, null), true);
      else if (kind === 'reply') store.rooms.transition(copy, 'contextObserved');
    }
    const poll = monitor(t, broker, async () => 'settled');
    await broker.t3AutoUnpair.sweep();
    assert.equal(store.cooperationFor(source.id)?.id, room.id);
    assert.deepEqual(poll.calls(), []);
  });
}

test('首个 T3 成员尚未读的旁观消息属于另一个已完成成员时，继续检查后者', async t => {
  const {broker, store, source, partner, agy, room} = t3RoomFixture(t);
  store.updatePeer(partner.id, {owner: 'user', t3ThreadId: 't3-second'});
  const accepted = store.rooms.accept({roomId: room.id, senderId: agy.id, expectedRevision: room.revision,
    callId: 'only-second-unread', body: '发给第一个用户窗口', addressees: [{peerId: source.id, replyRequired: false}],
  });
  store.rooms.transition(store.rooms.deliveryFor(accepted.message.id, source.id)!, 'contextObserved');
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-second']);
  assert.equal(store.cooperationFor(partner.id), undefined);
  assert.equal(store.cooperationFor(source.id)?.id, room.id);
  assert.equal(store.rooms.room(room.id)?.archived, false);
});
