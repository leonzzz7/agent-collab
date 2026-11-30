import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {Feishu} from '../lib/feishu.mjs';
import {DatabaseSync} from 'node:sqlite';

const config = {appId: 'cli_reactions', chatId: 'oc_group', owner: 'ou_owner',
  botId: 'ou_bot', project: '/tmp', runtime: 'codex', executionMode: 'reviewed-autonomy'};
const event = (id = 'om_request', extra = {}) => ({app: config.appId, id, chat: config.chatId,
  sender: config.owner, senderType: 'user', chatType: 'group', mentioned: true,
  text: '处理这个任务', ...extra});
const result = task => ({session: task.session || 'session-' + task.id,
  text: JSON.stringify({reply: '处理完成', next: null})});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
};

function mockTransport() {
  const own = new Map(), others = new Map(), operations = [], sent = [];
  let serial = 0;
  const key = (message, emoji) => message + ':' + emoji;
  const ids = (message, emoji) => own.get(key(message, emoji)) || [];
  const transport = {
    async send(out) { operations.push({kind: 'send', ...out}); sent.push(out); return 'om_delivery_' + sent.length; },
    async ownReactions(message, emoji) {
      operations.push({kind: 'list', message, emoji});
      return [...ids(message, emoji)];
    },
    async addReaction(message, emoji) {
      const id = 'reaction-' + (++serial);
      operations.push({kind: 'add', message, emoji, id});
      own.set(key(message, emoji), [...ids(message, emoji), id]);
      return id;
    },
    async removeReaction(message, id) {
      operations.push({kind: 'remove', message, id});
      for (const [scope, values] of own) {
        if (scope.startsWith(message + ':')) own.set(scope, values.filter(value => value !== id));
      }
    },
  };
  return {transport, operations, sent, ids,
    seed(message, emoji, id) { own.set(key(message, emoji), [...ids(message, emoji), id]); },
    other(message, emoji, id) { others.set(key(message, emoji), id); },
    others};
}

function fixture(t, options = {}) {
  const mock = options.mock || mockTransport();
  const store = new Store(options.path || ':memory:');
  const scoped = {...config, ...options.config};
  const service = new Service(store, mock.transport, scoped, options.runner || (async task => result(task)));
  let closed = false;
  async function close() {
    if (closed) return;
    service.disable();
    await service.reactions.stop();
    store.close();
    closed = true;
  }
  t.after(close);
  return {store, service, ...mock, close};
}

test('group and owner-private admission use only one OK on the exact input, without a fixed text opening', async t => {
  for (const chatType of ['group', 'p2p']) {
    const chat = chatType === 'group' ? config.chatId : 'oc_private';
    const f = fixture(t, {config: {chatId: chat, chatType}});
    const e = event('om_' + chatType, {chat, chatType, mentioned: chatType === 'group'});
    const queued = f.service.receive(e);
    assert.equal(typeof queued?.then, 'undefined');
    assert.equal(queued.queued, true);
    await f.service.reactions.flush();
    assert.equal(f.store.one('SELECT state FROM jobs').state, 'pending');
    assert.equal(f.ids(e.id, 'OK').length, 1);
    assert.equal(f.ids(e.id, 'OnIt').length, 0);
    assert.equal(f.service.receive(e).duplicate, true);
    await f.service.reactions.flush();
    assert.equal(f.operations.filter(op => op.kind === 'add').length, 1);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM job_reactions').n, 1);
    await f.service.flush();
    assert.deepEqual(f.sent, []);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n, 0);
  }
});

test('unrelated, self, bot, local and owner-confirmation inputs do not acquire user task reactions', async t => {
  const f = fixture(t);
  assert.ok(f.service.receive(event('om_unrelated', {mentioned: false})).ignored);
  assert.ok(f.service.receive(event('om_self', {sender: config.botId, senderType: 'app'})).ignored);
  const notice = f.service.receive(event('om_bot_notice', {sender: 'ou_peer', senderType: 'app'}));
  assert.equal(notice.queued, true);
  const task = f.store.task(notice.task);
  f.store.queue(task.id, 'conversation', {event: event('local:test', {source: 'local-cli', senderType: 'local'})});
  f.store.queue(task.id, 'conversation', {event: event('om_confirmation', {source: 'owner-confirmation'})});
  f.store.queue(task.id, 'execute', {event: event('om_legacy_execute')});
  await f.service.reactions.flush();
  assert.equal(f.store.one('SELECT COUNT(*) n FROM job_reactions').n, 0);
  assert.deepEqual(f.operations, []);
});

test('only the running item shows OnIt; completion removes its OK, OnIt and legacy Typing without touching others', async t => {
  const started = deferred(), release = deferred();
  const f = fixture(t, {runner: async task => {
    started.resolve(); await release.promise; return result(task);
  }});
  t.after(() => release.resolve());
  const first = f.service.receive(event());
  f.service.receive(event('om_queued_followup', {root: 'om_request'}));
  await f.service.reactions.flush();
  const running = f.service.tick();
  await started.promise;
  await f.service.reactions.flush();
  assert.equal(f.store.one("SELECT COUNT(*) n FROM jobs WHERE state='running'").n, 1);
  assert.equal(f.store.task(first.task).state, 'ready');
  assert.equal(f.ids('om_request', 'OnIt').length, 1);
  assert.equal(f.ids('om_queued_followup', 'OK').length, 1);
  assert.equal(f.ids('om_queued_followup', 'OnIt').length, 0);
  f.seed('om_request', 'Typing', 'another-own-typing');
  f.other('om_request', 'Typing', 'another-person-typing');
  release.resolve();
  await running;
  await f.service.reactions.flush();
  assert.equal(f.ids('om_request', 'Typing').length, 0);
  assert.equal(f.ids('om_request', 'OnIt').length, 0);
  assert.equal(f.ids('om_request', 'OK').length, 0);
  assert.equal(f.ids('om_queued_followup', 'OK').length, 1);
  assert.equal(f.others.get('om_request:Typing'), 'another-person-typing');
  assert.ok(f.operations.filter(op => op.kind === 'add').every(op => ['OK', 'OnIt'].includes(op.emoji)));
  assert.ok(!f.operations.some(op => op.kind === 'remove' && op.id === 'another-person-typing'));
});

test('failure and a denied sensitive action clear reactions without opening a private approval', async t => {
  for (const approval of [false, true]) {
    const started = deferred(), release = deferred();
    const f = fixture(t, {runner: async () => {
      started.resolve(); await release.promise;
      if (approval) throw Object.assign(Error('sensitive action blocked'), {approvalReview: {
        action: {type: 'command', command: 'sensitive-test-operation'},
        review: {riskLevel: 'high', rationale: 'needs owner confirmation'},
      }});
      throw Error('test execution failure');
    }});
    t.after(() => release.resolve());
    const input = event('om_failure_' + approval);
    const queued = f.service.receive(input);
    const running = f.service.tick();
    await started.promise;
    await f.service.reactions.flush();
    assert.equal(f.ids(input.id, 'OnIt').length, 1);
    release.resolve();
    await running;
    await f.service.reactions.flush();
    assert.equal(f.store.task(queued.task).state,'failed');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM owner_confirmations').n,0);
    assert.equal(f.store.one("SELECT COUNT(*) n FROM outbox WHERE receive_id_type='open_id'").n,0);
    assert.equal(f.ids(input.id, 'OnIt').length, 0);
    assert.equal(f.ids(input.id, 'OK').length, 0);
  }
});

test('pausing and cancelling a running topic remove status reactions without acknowledging the control message as a task', async t => {
  for (const command of ['暂停这个任务', '取消这个任务']) {
    const started = deferred();
    const f = fixture(t, {runner: async (_, __, ___, {signal}) => {
      started.resolve();
      await new Promise(resolve => signal.aborted ? resolve() : signal.addEventListener('abort', resolve, {once: true}));
      throw Error('aborted by owner');
    }});
    const input = event('om_control_target_' + (command.startsWith('暂停') ? 'pause' : 'cancel'));
    const queued = f.service.receive(input);
    const running = f.service.tick();
    await started.promise;
    await f.service.reactions.flush();
    assert.equal(f.ids(input.id, 'OnIt').length, 1);
    f.service.receive(event('om_control', {root: input.id, text: command}));
    await running;
    await f.service.reactions.flush();
    assert.equal(f.store.task(queued.task).state, command.startsWith('暂停') ? 'paused' : 'cancelled');
    assert.equal(f.ids(input.id, 'OnIt').length, 0);
    assert.equal(f.ids(input.id, 'OK').length, 0);
    assert.equal(f.ids('om_control', 'OK').length, 0);
  }
});

test('a successful POST whose receipt times out is recovered through list rather than creating another acknowledgement', async t => {
  const f = fixture(t);
  const add = f.transport.addReaction;
  let lost = true;
  f.transport.addReaction = async (message, emoji) => {
    const id = await add(message, emoji);
    if (lost) { lost = false; throw Error('response timed out after remote success'); }
    return id;
  };
  f.service.receive(event());
  await f.service.reactions.flush();
  assert.equal(f.ids('om_request', 'OK').length, 1);
  assert.equal(f.store.one('SELECT received FROM job_reactions').received, null);
  f.store.run('UPDATE job_reactions SET retry_at=0');
  await f.service.reactions.flush();
  assert.equal(f.store.one('SELECT received FROM job_reactions').received, f.ids('om_request', 'OK')[0]);
  assert.equal(f.operations.filter(op => op.kind === 'add' && op.emoji === 'OK').length, 1);
});

test('restart recovery clears lost-ID status reactions from uncertain work without replaying execution', async t => {
  const root = mkdtempSync(join(tmpdir(), 'collab-reaction-restart-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite'), mock = mockTransport();
  const first = fixture(t, {path, mock});
  const admitted = first.service.receive(event());
  await first.service.reactions.flush();
  first.store.claimJob();
  await first.service.reactions.flush();
  assert.equal(first.ids('om_request', 'OnIt').length, 1);
  first.seed('om_request', 'Typing', 'legacy-uncommitted-typing');
  first.store.run('UPDATE job_reactions SET processing=NULL');
  await first.close();
  const restarted = fixture(t, {path, mock, runner: async () => { throw Error('uncertain work must not execute'); }});
  assert.equal(restarted.store.recover(), 1);
  await restarted.service.reactions.flush();
  assert.equal(restarted.store.task(admitted.task).state, 'uncertain');
  assert.equal(restarted.store.nextJob(), undefined);
  assert.equal(restarted.ids('om_request', 'Typing').length, 0);
  assert.equal(restarted.ids('om_request', 'OnIt').length, 0);
  assert.equal(restarted.ids('om_request', 'OK').length, 0);
  assert.equal(restarted.store.one('SELECT settled FROM job_reactions').settled, 1);
});

test('repeated wakeups share one in-flight request and exhausted acknowledgement retries do not block model work', async t => {
  const f = fixture(t);
  const list = f.transport.ownReactions, release = deferred(), entered = deferred();
  let calls = 0, active = 0, peak = 0;
  f.transport.ownReactions = async (...args) => {
    calls++; active++; peak = Math.max(peak, active); entered.resolve();
    try { await release.promise; return await list(...args); }
    finally { active--; }
  };
  f.service.receive(event());
  await entered.promise;
  const flushes = Array.from({length: 6}, () => f.service.reactions.flush());
  assert.equal(calls, 1);
  release.resolve();
  await Promise.all(flushes);
  assert.equal(peak, 1);
  assert.equal(f.operations.filter(op => op.kind === 'add').length, 1);

  const failing = fixture(t);
  let attempts = 0, modelCalls = 0;
  failing.transport.ownReactions = async () => { attempts++; throw Error('reaction API unavailable'); };
  failing.service.conversationRunner = async task => { modelCalls++; return result(task); };
  failing.service.receive(event('om_api_unavailable'));
  await failing.service.reactions.flush();
  for (let i = 0; i < 5; i++) {
    failing.store.run('UPDATE job_reactions SET retry_at=0');
    await failing.service.reactions.flush();
  }
  assert.equal(attempts, 3);
  await failing.service.tick();
  await failing.service.reactions.flush();
  assert.equal(modelCalls, 1);
  assert.equal(failing.store.one('SELECT state FROM jobs').state, 'done');
  failing.store.run("UPDATE outbox SET reaction_deadline=? WHERE reaction_job IS NOT NULL", Date.now() - 1);
  await failing.service.flush();
  assert.ok(failing.sent.some(out => out.body === '处理完成'));
});

test('blocked reaction IO does not delay execution, holds the result for bounded cleanup, and is awaited by stop', async t => {
  const f = fixture(t), release = deferred(), entered = deferred();
  const list = f.transport.ownReactions;
  let modelCalls = 0;
  f.transport.ownReactions = async (...args) => {
    entered.resolve(); await release.promise; return list(...args);
  };
  f.service.conversationRunner = async task => { modelCalls++; return result(task); };
  f.service.receive(event());
  await entered.promise;
  try {
    await f.service.tick();
    assert.equal(modelCalls, 1);
    assert.equal(f.store.one('SELECT state FROM jobs').state, 'done');
    assert.ok(!f.sent.some(out => out.body === '处理完成'));
    f.store.run("UPDATE outbox SET reaction_deadline=? WHERE reaction_job IS NOT NULL", Date.now() - 1);
    await f.service.flush();
    assert.ok(f.sent.some(out => out.body === '处理完成'));
    let stopped = false;
    f.service.disable();
    const stopping = f.service.reactions.stop().then(() => { stopped = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopped, false);
    release.resolve();
    await stopping;
    assert.equal(stopped, true);
  } finally { release.resolve(); }
});

test('a quick task never acquires late status reactions after its model work has finished', async t => {
  for (const delayedEmoji of ['OK', 'OnIt']) {
    const releaseLookup = deferred(), lookupEntered = deferred(), modelStarted = deferred(), finish = deferred();
    const f = fixture(t, {runner: async task => {
      modelStarted.resolve(); await finish.promise; return result(task);
    }});
    const list = f.transport.ownReactions;
    let delayed = false;
    f.transport.ownReactions = async (message, emoji) => {
      if (!delayed && emoji === delayedEmoji) {
        delayed = true; lookupEntered.resolve(); await releaseLookup.promise;
      }
      return list(message, emoji);
    };
    try {
      f.service.receive(event('om_fast_' + delayedEmoji));
      if (delayedEmoji === 'OnIt') await f.service.reactions.flush();
      const running = f.service.tick();
      await modelStarted.promise;
      await lookupEntered.promise;
      finish.resolve();
      await running;
      releaseLookup.resolve();
      await f.service.reactions.flush();
      assert.equal(f.store.one('SELECT state FROM jobs').state, 'done');
      assert.equal(f.operations.filter(op => op.kind === 'add' && op.emoji === 'OnIt').length, 0);
      assert.equal(f.ids('om_fast_' + delayedEmoji, 'OK').length, 0);
      assert.equal(f.ids('om_fast_' + delayedEmoji, 'OnIt').length, 0);
    } finally { finish.resolve(); releaseLookup.resolve(); }
  }
});

test('more than twenty acknowledged queued messages cannot starve a later running message', async t => {
  const f = fixture(t);
  for (let i = 0; i < 25; i++) f.service.receive(event('om_batch_' + i));
  for (let i = 0; i < 3; i++) await f.service.reactions.flush();
  assert.equal(f.ids('om_batch_24', 'OK').length, 1);
  const later = f.store.one("SELECT job FROM job_reactions WHERE message='om_batch_24'");
  f.store.run("UPDATE jobs SET state='running' WHERE id=?", later.job);
  await f.service.reactions.flush();
  assert.equal(f.ids('om_batch_24', 'OnIt').length, 1);
  assert.equal(f.ids('om_batch_0', 'OnIt').length, 0);
});

test('paginated Feishu cleanup removes only this application’s exact Typing reaction IDs with bounded requests', async t => {
  const f = fixture(t);
  f.service.receive(event());
  await f.service.reactions.flush();
  f.store.run("UPDATE jobs SET state='done'");
  const adapter = Object.create(Feishu.prototype), requests = [];
  adapter.config = {...config};
  const reaction = (id, operatorType, operator, emoji = 'Typing') => ({reaction_id: id,
    operator: {operator_type: operatorType, operator_id: operator}, reaction_type: {emoji_type: emoji}});
  adapter.client = {request: async request => {
    requests.push(request);
    assert.equal(request.timeout, 5000);
    if (request.method === 'DELETE') return {code: 0, data: {}};
    if (request.params.reaction_type !== 'Typing') return {code: 0, data: {items: [], has_more: false}};
    if (!request.params.page_token) return {code: 0, data: {items: [
      reaction('own-1', 'app', config.appId), reaction('human', 'user', config.owner),
      reaction('other-app', 'app', 'cli_someone_else'), reaction('wrong-emoji', 'app', config.appId, 'OK'),
    ], has_more: true, page_token: 'next-page'}};
    assert.equal(request.params.page_token, 'next-page');
    return {code: 0, data: {items: [reaction('own-1', 'app', config.appId),
      reaction('own-2', 'app', config.appId), reaction('bot-id-is-not-app-id', 'app', config.botId)], has_more: false}};
  }};
  f.transport.ownReactions = (...args) => adapter.ownReactions(...args);
  f.transport.removeReaction = (...args) => adapter.removeReaction(...args);
  await f.service.reactions.flush();
  assert.deepEqual(requests.filter(x => x.method === 'DELETE').map(x => x.url.split('/').at(-1)), ['own-1', 'own-2']);
  assert.equal(f.store.one('SELECT settled FROM job_reactions').settled, 1);
});

test('incomplete reaction pagination cannot delete partially listed reactions or expose raw endpoint errors', async t => {
  for (const failure of ['missing-token', 'repeated-token', 'malformed-list', 'api-error']) {
    const f = fixture(t);
    f.service.receive(event('om_page_' + failure));
    await f.service.reactions.flush();
    f.store.run("UPDATE jobs SET state='done'");
    const adapter = Object.create(Feishu.prototype), requests = [];
    adapter.config = {...config};
    adapter.client = {request: async request => {
      requests.push(request);
      assert.equal(request.timeout, 5000);
      if (failure === 'api-error') throw Error('raw provider secret must stay local');
      if (failure === 'malformed-list') return {code: 0, data: {items: null, has_more: false}};
      return {code: 0, data: {items: [{reaction_id: 'partial-own', operator: {
        operator_type: 'app', operator_id: config.appId}, reaction_type: {emoji_type: 'Typing'}}],
        has_more: true, ...(failure === 'repeated-token' ? {page_token: 'same-token'} : {})}};
    }};
    f.transport.ownReactions = (...args) => adapter.ownReactions(...args);
    f.transport.removeReaction = (...args) => adapter.removeReaction(...args);
    await f.service.reactions.flush();
    assert.equal(requests.filter(x => x.method === 'DELETE').length, 0);
    const state = f.store.one('SELECT settled,error FROM job_reactions');
    assert.equal(state.settled, 0);
    assert.ok(state.error);
    assert.ok(!state.error.includes('provider secret'));
  }
});

test('an unavailable initial acknowledgement produces one durable fallback across retries and restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'collab-reaction-fallback-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite'), mock = mockTransport();
  mock.transport.ownReactions = async () => { throw Error('reaction endpoint unavailable'); };
  const first = fixture(t, {path, mock});
  first.service.receive(event());
  await first.service.reactions.flush();
  await first.service.flush();
  const fallback = first.store.one('SELECT fallback FROM job_reactions').fallback;
  assert.ok(fallback);
  assert.equal(first.store.one('SELECT body FROM outbox WHERE id=?', fallback).body,
    '已收到任务。接收表情暂时不可用。');
  for (let i = 0; i < 4; i++) {
    first.store.run('UPDATE job_reactions SET retry_at=0');
    await first.service.reactions.flush();
    await first.service.flush();
  }
  assert.equal(first.store.one('SELECT COUNT(*) n FROM outbox').n, 1);
  assert.equal(mock.sent.length, 1);
  first.store.run('UPDATE job_reactions SET attempts=0,retry_at=0');
  await first.close();
  const restarted = fixture(t, {path, mock});
  await restarted.service.reactions.flush();
  await restarted.service.flush();
  assert.equal(restarted.store.one('SELECT fallback FROM job_reactions').fallback, fallback);
  assert.equal(restarted.store.one('SELECT COUNT(*) n FROM outbox').n, 1);
  assert.equal(mock.sent.length, 1);
});

test('private consultation answers never emit a fallback acknowledgement into their original group', async t => {
  const f = fixture(t);
  f.transport.ownReactions = async () => { throw Error('reaction endpoint unavailable'); };
  const task = f.store.createTask({title: 'group consultation', project: config.project,
    runtime: config.runtime, owner: config.owner});
  f.store.queue(task.id, 'conversation', {event: event('om_private_answer', {
    privateReply: true, sourceChat: 'oc_private', sourceChatType: 'p2p',
  }), replyRoot: 'om_original_group_task'});
  await f.service.reactions.flush();
  await f.service.flush();
  assert.equal(f.store.one('SELECT fallback FROM job_reactions').fallback, null);
  assert.deepEqual(f.sent, []);
});

test('a reaction failure after fast completion cannot generate a late fallback opening', async t => {
  const f = fixture(t), entered = deferred(), release = deferred();
  f.transport.ownReactions = async () => {
    entered.resolve(); await release.promise; throw Error('late acknowledgement failure');
  };
  try {
    f.service.receive(event());
    await entered.promise;
    await f.service.tick();
    assert.equal(f.store.one('SELECT state FROM jobs').state, 'done');
    release.resolve();
    await f.service.reactions.flush();
    assert.equal(f.store.one('SELECT fallback FROM job_reactions').fallback, null);
    assert.ok(!f.store.one("SELECT id FROM outbox WHERE body='已收到任务。接收表情暂时不可用。'"));
    f.store.run('UPDATE outbox SET reaction_deadline=? WHERE reaction_job IS NOT NULL', Date.now() - 1);
    await f.service.flush();
    assert.deepEqual(f.sent.map(out => out.body), ['处理完成']);
  } finally { release.resolve(); }
});

test('an undelivered fallback is not retried after the task has finished', async t => {
  const started = deferred(), finish = deferred(), failReaction = deferred();
  const f = fixture(t, {runner: async task => {
    started.resolve(); await finish.promise; return result(task);
  }});
  const send = f.transport.send;
  let fallbackAttempts = 0;
  f.transport.ownReactions = async () => { await failReaction.promise; throw Error('reaction unavailable'); };
  f.transport.send = async out => {
    if (out.body === '已收到任务。接收表情暂时不可用。' && ++fallbackAttempts === 1) throw Error('first delivery unavailable');
    return send(out);
  };
  try {
    f.service.receive(event());
    const running = f.service.tick();
    await started.promise;
    failReaction.resolve();
    await f.service.reactions.flush();
    await new Promise(resolve => setImmediate(resolve));
    const fallback = f.store.one('SELECT fallback FROM job_reactions').fallback;
    assert.ok(fallback);
    assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?', fallback).state, 'pending');
    assert.equal(fallbackAttempts, 1);
    finish.resolve();
    await running;
    await f.service.reactions.flush();
    f.store.run('UPDATE outbox SET reaction_deadline=? WHERE reaction_job IS NOT NULL', Date.now() - 1);
    await f.service.flush();
    assert.equal(fallbackAttempts, 1);
    assert.deepEqual(f.sent.map(out => out.body), ['处理完成']);
    assert.notEqual(f.store.one('SELECT state FROM outbox WHERE id=?', fallback).state, 'sent');
  } finally { finish.resolve(); failReaction.resolve(); }
});

test('all own status reactions are cleared and committed before the result replies to the assigning message', async t => {
  const started = deferred(), finish = deferred(), cleanupStarted = deferred(), cleanupReleased = deferred();
  const f = fixture(t, {runner: async task => {
    started.resolve(); await finish.promise; return result(task);
  }});
  const input = event('om_assigning_message');
  const send = f.transport.send, remove = f.transport.removeReaction;
  f.transport.send = async out => {
    if (out.body === '处理完成') {
      for (const emoji of ['OK', 'OnIt', 'Typing']) assert.equal(f.ids(input.id, emoji).length, 0);
      assert.equal(f.store.one('SELECT settled FROM job_reactions').settled, 1);
      assert.equal(out.root, input.id);
    }
    return send(out);
  };
  try {
    f.service.receive(input);
    await f.service.reactions.flush();
    const running = f.service.tick();
    await started.promise;
    await f.service.reactions.flush();
    f.seed(input.id, 'Typing', 'legacy-status');
    f.transport.removeReaction = async (...args) => {
      cleanupStarted.resolve(); await cleanupReleased.promise; return remove(...args);
    };
    finish.resolve();
    await running;
    await cleanupStarted.promise;
    assert.ok(!f.sent.some(out => out.body === '处理完成'));
    assert.equal(f.store.one("SELECT state FROM outbox WHERE body='处理完成'").state, 'pending');
    cleanupReleased.resolve();
    await f.service.reactions.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.sent.map(out => [out.body, out.root]), [['处理完成', input.id]]);
  } finally { finish.resolve(); cleanupReleased.resolve(); }
});

test('a cleanup outage holds a result for at most the grace deadline and never loses or duplicates it', async t => {
  const f = fixture(t);
  f.service.receive(event());
  await f.service.reactions.flush();
  f.transport.removeReaction = async () => { throw Error('cleanup endpoint unavailable'); };
  await f.service.tick();
  await f.service.reactions.flush();
  const out = f.store.one("SELECT * FROM outbox WHERE body='处理完成'");
  assert.equal(out.state, 'pending');
  assert.ok(out.reaction_job);
  assert.ok(out.reaction_deadline > Date.now());
  assert.ok(out.reaction_deadline <= Date.now() + 8000);
  assert.ok(!f.sent.some(sent => sent.body === '处理完成'));
  f.store.run('UPDATE outbox SET reaction_deadline=? WHERE id=?', Date.now() - 1, out.id);
  await f.service.flush();
  await f.service.flush();
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?', out.id).state, 'sent');
  assert.equal(f.sent.filter(sent => sent.body === '处理完成').length, 1);
  assert.equal(f.store.one('SELECT settled FROM job_reactions').settled, 0);
});

test('opening the previous ledger schema reclaims old settled OnIt and Typing without replaying completed tasks', async t => {
  const root = mkdtempSync(join(tmpdir(), 'collab-reaction-old-schema-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite'), previous = new DatabaseSync(path), mock = mockTransport();
  previous.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,project TEXT NOT NULL,
    runtime TEXT NOT NULL,session TEXT,owner TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'ready');
    CREATE TABLE jobs(id TEXT PRIMARY KEY,task TEXT NOT NULL,consult TEXT,kind TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',error TEXT);
    CREATE TABLE job_reactions(job TEXT PRIMARY KEY,message TEXT NOT NULL UNIQUE,received TEXT,processing TEXT,
      phase TEXT NOT NULL DEFAULT '',settled INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,error TEXT);`);
  previous.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?)').run('T-legacy', 'completed task', config.project, 'codex', 'old-session', config.owner, 'done');
  previous.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?)').run('legacy-job', 'T-legacy', null, 'conversation',
    JSON.stringify({event: event('om_old_message'), replyRoot: 'om_old_message'}), 'done', null);
  previous.prepare('INSERT INTO job_reactions(job,message,received,phase,settled) VALUES(?,?,?,?,?)')
    .run('legacy-job', 'om_old_message', 'old-received-onit', 'finished', 1);
  previous.close();
  mock.seed('om_old_message', 'OnIt', 'old-received-onit');
  mock.seed('om_old_message', 'Typing', 'old-typing');
  const migrated = fixture(t, {path, mock});
  assert.equal(migrated.store.one('SELECT settled FROM job_reactions').settled, 0);
  await migrated.service.reactions.flush();
  assert.equal(migrated.ids('om_old_message', 'OnIt').length, 0);
  assert.equal(migrated.ids('om_old_message', 'Typing').length, 0);
  assert.equal(migrated.store.one('SELECT settled FROM job_reactions').settled, 1);
  assert.equal(migrated.store.one('SELECT state FROM jobs').state, 'done');
  assert.equal(migrated.store.nextJob(), undefined);
  assert.deepEqual(migrated.sent, []);
});

test('transports without reaction capability retain their ordinary text acknowledgement', async t => {
  const mock = mockTransport();
  delete mock.transport.ownReactions;
  delete mock.transport.addReaction;
  delete mock.transport.removeReaction;
  const f = fixture(t, {mock});
  f.service.receive(event());
  await f.service.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].root, 'om_request');
});
