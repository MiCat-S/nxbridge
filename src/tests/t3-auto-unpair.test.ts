import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { Broker, type Adapters } from '../broker/coordinator.js';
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

test('协调器重启后仍可识别已关闭的 T3 用户窗口', async t => {
  const tmp = temporaryDirectory(), home = tmp.directory, file = path.join(home, 'nxbridge.db');
  let store = new Store(file);
  let broker: Broker | undefined;
  t.after(async () => { await broker?.stop(); store.close(); await tmp.cleanup(); });
  const input = registration('codex', 'foreground', {t3ThreadId: 't3-codex', endpoint: {
    mode: 'embedded', processKind: 'foreground', address: '', epoch: 'foreground', pid: process.pid, procStart: 'test', configHome: home,
  }});
  const codex = store.register(input), claude = store.register(registration('claude', 'partner'));
  const pair = store.pair(claude.id, codex.id);
  store.endContext({host: 'codex', sessionId: 'foreground', callId: 'exit'});
  store.deactivate(codex.id);
  store.updatePeer(codex.id, {state:'offline'});
  store.close();

  store = new Store(file);
  broker = new Broker(store, {...DEFAULT_CONFIG, t3AutoUnpair:true}, {claude:new FakeAdapter(), codex:new FakeAdapter()} as unknown as Adapters, home);
  const poll = monitor(t, broker, async () => 'settled');
  await broker.t3AutoUnpair.sweep();
  assert.deepEqual(poll.calls(), ['t3-codex']);
  assert.equal(store.pairById(pair.id)?.archived, true);
});
