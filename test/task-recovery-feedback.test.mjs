import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const baseConfig = {appId: 'cli_recovery', chatId: 'oc_group', botId: 'ou_bot', owner: 'ou_owner',
  project: '/tmp', runtime: 'codex', model: 'fixed-test-model', executionMode: 'reviewed-autonomy'};
const message = (id = 'om_initial', extra = {}) => ({app: baseConfig.appId, id, chat: baseConfig.chatId,
  chatType: 'group', sender: baseConfig.owner, senderType: 'user', mentioned: true,
  text: 'Original authorized request', created: Date.now() + 1, ...extra});
const completed = task => ({session: task.session || 'session-' + task.id,
  text: JSON.stringify({reply: 'New instruction completed', next: null})});
const timeout = () => Object.assign(Error('mock executor deadline; RAW_ERROR_MUST_NOT_ENTER_OWNER_DM'),
  {code: 'AGENT_TIMEOUT', timeoutMs: 900000});

function fixture(t, options = {}) {
  const store = new Store(options.path || ':memory:');
  const sent = [], observed = [], own = new Map();
  let serial = 0;
  const key = (message, emoji) => message + ':' + emoji;
  const transport = options.transport || {
    async send(out) { sent.push({...out}); return 'om_delivery_' + (++serial); },
    async ownReactions(message, emoji) { return [...(own.get(key(message, emoji)) || [])]; },
    async addReaction(message, emoji) {
      const id = 'reaction-' + (++serial);
      own.set(key(message, emoji), [...(own.get(key(message, emoji)) || []), id]);
      return id;
    },
    async removeReaction(message, id) {
      for (const [scope, ids] of own) if (scope.startsWith(message + ':')) own.set(scope, ids.filter(x => x !== id));
    },
  };
  const config = {...baseConfig, ...options.config};
  const service = new Service(store, transport, config, async (task, kind, prompt, runtimeOptions) => {
    const job = store.one("SELECT id,input FROM jobs WHERE task=? AND state='running'", task.id);
    observed.push({task: task.id, session: task.session, project: task.project,
      model: runtimeOptions.config.model, job: job.id, input: JSON.parse(job.input)});
    return options.runner ? options.runner(task, kind, prompt, runtimeOptions) : completed(task);
  });
  let closed = false;
  async function close() {
    if (closed) return;
    service.disable(); await service.reactions.stop(); store.close(); closed = true;
  }
  t.after(close);
  return {store, service, sent, transport, observed, own, config, close};
}

async function settle(service) {
  await service.reactions.flush();
  await new Promise(resolve => setImmediate(resolve));
  await service.flush();
}

function failureAt(fixture, task) {
  return Number(fixture.store.one('SELECT value FROM meta WHERE key=?', 'task:failed-at:' + task)?.value);
}

async function failFirst(f, e = message()) {
  let calls = 0;
  f.service.conversationRunner = async (task, kind, prompt, options) => {
    calls++;
    if (calls === 1) { options.onSession('persistent-native-session'); throw Error('first execution failed'); }
    return completed(task);
  };
  const first = f.service.receive(e);
  await f.service.tick();
  await settle(f.service);
  return first;
}

test('owner fresh group mention resumes the same failed task and session using only the new instruction', async t => {
  let calls = 0;
  const f = fixture(t, {runner: async (task, kind, prompt, options) => {
    if (++calls === 1) { options.onSession('persistent-native-session'); throw Error('first execution failed'); }
    return completed(task);
  }});
  const first = f.service.receive(message());
  f.service.receive(message('om_old_pending', {root: 'om_initial', text: 'Old queued followup must not execute'}));
  const original = f.store.one('SELECT id FROM jobs ORDER BY rowid');
  const oldPending = f.store.one('SELECT id FROM jobs ORDER BY rowid DESC');
  await f.service.tick();
  await settle(f.service);
  assert.equal(f.store.task(first.task).state, 'failed');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?', oldPending.id).state, 'pending');

  const fresh = message('om_recovery', {root: 'om_initial', text: 'New explicit instruction after checking progress',
    created: failureAt(f, first.task) + 1});
  const recovery = f.service.receive(fresh);
  assert.equal(recovery.resumed, true);
  assert.equal(recovery.task, first.task);
  assert.equal(f.store.task(first.task).session, 'persistent-native-session');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?', original.id).state, 'failed');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?', oldPending.id).state, 'cancelled');
  const newJob = f.store.nextJob();
  assert.equal(JSON.parse(newJob.input).event.id, fresh.id);
  assert.equal(JSON.parse(newJob.input).event.text, fresh.text);
  assert.equal(f.service.receive(fresh).duplicate, true);
  assert.equal(f.store.one("SELECT COUNT(*) n FROM jobs WHERE state='pending'").n, 1);
  await f.service.tick();
  await settle(f.service);
  assert.equal(calls, 2);
  assert.equal(f.observed[1].task, first.task);
  assert.equal(f.observed[1].session, 'persistent-native-session');
  assert.equal(f.observed[1].project, f.observed[0].project);
  assert.equal(f.observed[1].model, f.observed[0].model);
  assert.equal(f.observed[1].input.event.text, fresh.text);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tasks').n, 1);
  assert.equal(f.store.one("SELECT COUNT(*) n FROM jobs WHERE state='done'").n, 1);
});

test('unmentioned owner, other humans and bots cannot revive a failed topic; independent group assignments still work', async t => {
  const f = fixture(t);
  const first = await failFirst(f);
  const count = f.store.one('SELECT COUNT(*) n FROM jobs').n;
  for (const [id, extra] of [
    ['om_owner_no_mention', {mentioned: false}],
    ['om_other_human', {sender: 'ou_colleague'}],
    ['om_other_bot', {sender: 'ou_peer', senderType: 'app'}],
    ['om_private_consultation', {privateReply: true}],
  ]) {
    const result = f.service.receive(message(id, {root: 'om_initial', ...extra}));
    assert.ok(!result.queued);
    assert.equal(f.store.task(first.task).state, 'failed');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, count);
  }
  const independent = f.service.receive(message('om_separate_topic', {sender: 'ou_colleague', text: 'Separate group assignment'}));
  assert.equal(independent.queued, true);
  assert.notEqual(independent.task, first.task);
  assert.equal(f.store.task(first.task).state, 'failed');
});

test('paired-owner ordinary private followup is an explicit instruction for failed-task recovery', async t => {
  const f = fixture(t, {config: {chatId: 'oc_private', chatType: 'p2p'}});
  const first = await failFirst(f, message('om_private_initial', {chat: 'oc_private', chatType: 'p2p', mentioned: false}));
  const next = message('om_private_recovery', {chat: 'oc_private', chatType: 'p2p', mentioned: false,
    text: 'Continue from the verified state with this new instruction', created: failureAt(f, first.task) + 1});
  const recovered = f.service.receive(next);
  assert.equal(recovered.resumed, true);
  assert.equal(recovered.task, first.task);
  assert.equal(f.store.task(first.task).session, 'persistent-native-session');
  assert.equal(f.service.receive(next).duplicate, true);
  await f.service.tick();
  await settle(f.service);
  assert.equal(f.store.one("SELECT COUNT(*) n FROM jobs WHERE state='done'").n, 1);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tasks').n, 1);
});

test('protected topic states give one useful blocked response and cannot be revived by mentions or owner private text', async t => {
  const checks = {
    paused: [/暂停/, /继续|恢复/], uncertain: [/核对|中断|不确定/, /核对/],
    cancelled: [/取消/, /新任务|新.*话题|\/new/], waiting_approval: [/审批|授权/, /新.*话题|处理范围/],
  };
  for (const chatType of ['group', 'p2p']) for (const [state, patterns] of Object.entries(checks)) {
    const chat = chatType === 'group' ? baseConfig.chatId : 'oc_private';
    const f = fixture(t, {config: {chatId: chat, chatType}});
    const first = f.service.receive(message('om_protected_initial', {chat, chatType, mentioned: chatType === 'group'}));
    f.store.run('UPDATE tasks SET state=? WHERE id=?', state, first.task);
    f.store.run('UPDATE jobs SET state=? WHERE task=?', state === 'paused' ? 'cancelled' : state, first.task);
    await settle(f.service);
    const before = f.store.one('SELECT COUNT(*) n FROM outbox').n;
    const follow = message('om_protected_follow', {chat, chatType, mentioned: chatType === 'group',
      root: chatType === 'group' ? 'om_protected_initial' : null, text: 'Please continue this task'});
    assert.equal(f.service.receive(follow).blocked, state);
    assert.equal(f.store.task(first.task).state, state);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 1);
    const feedback = f.store.one('SELECT body FROM outbox ORDER BY rowid DESC').body;
    if(state==='waiting_approval')assert.doesNotMatch(feedback,/\/confirm|\/reject/);
    for (const pattern of patterns) assert.match(feedback, pattern);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n, before + 1);
    assert.equal(f.service.receive(follow).duplicate, true);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n, before + 1);
    await settle(f.service);
    assert.equal(f.store.one("SELECT COUNT(*) n FROM job_reactions WHERE message='om_protected_follow'").n, 0);
  }
});

test('running or native-approval-waiting jobs prevent failed-task auto recovery even if the task flag says failed', async t => {
  for (const jobState of ['running', 'waiting_approval']) {
    const f = fixture(t);
    const initial = f.service.receive(message());
    f.store.run("UPDATE tasks SET state='failed' WHERE id=?", initial.task);
    const failedAt = Date.now();
    f.store.run('INSERT INTO meta(key,value) VALUES(?,?)', 'task:failed-at:' + initial.task, String(failedAt));
    f.store.run('UPDATE jobs SET state=? WHERE task=?', jobState, initial.task);
    const received = f.service.receive(message('om_must_not_resume', {root: 'om_initial', text: 'New instruction', created: failedAt + 1}));
    assert.ok(!received.resumed);
    assert.ok(!received.queued);
    assert.equal(f.store.task(initial.task).state, 'failed');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 1);
    assert.equal(f.store.one('SELECT state FROM jobs').state, jobState);
  }
});

test('failure cutoff blocks stale or undated owner history but accepts a genuinely newer explicit instruction', async t => {
  const f = fixture(t);
  const first = await failFirst(f);
  const cutoff = failureAt(f, first.task);
  assert.ok(Number.isFinite(cutoff) && cutoff > 0);
  for (const [id, created] of [['om_stale_history', cutoff - 1], ['om_equal_history', cutoff],
    ['om_unknown_time', undefined], ['om_zero_time', 0]]) {
    const received = f.service.receive(message(id, {root: 'om_initial', source: 'platform-history', created}));
    assert.ok(!received.queued);
    assert.ok(!received.resumed);
    assert.equal(f.store.task(first.task).state, 'failed');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 1);
  }
  const accepted = f.service.receive(message('om_new_history', {root: 'om_initial', source: 'platform-history',
    created: cutoff + 1, text: 'New explicit instruction sent after the failure'}));
  assert.equal(accepted.resumed, true);
  assert.equal(accepted.task, first.task);
  assert.equal(f.store.task(first.task).session, 'persistent-native-session');
  assert.equal(JSON.parse(f.store.nextJob().input).event.id, 'om_new_history');
});

test('restart preserves an existing failure cutoff and seeds a cutoff for previously failed tasks without one', async t => {
  const root = mkdtempSync(join(tmpdir(), 'collab-failure-cutoff-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite');
  const first = fixture(t, {path});
  const failed = await failFirst(first);
  const preserved = Date.now() - 60000;
  first.store.run('UPDATE meta SET value=? WHERE key=?', String(preserved), 'task:failed-at:' + failed.task);
  const legacy = first.store.createTask({title: 'legacy failed task', project: baseConfig.project,
    runtime: baseConfig.runtime, owner: baseConfig.owner});
  first.store.run("UPDATE tasks SET state='failed' WHERE id=?", legacy.id);
  assert.equal(first.store.one('SELECT value FROM meta WHERE key=?', 'task:failed-at:' + legacy.id), undefined);
  await first.close();
  const beforeReopen = Date.now();
  const reopened = fixture(t, {path});
  assert.equal(failureAt(reopened, failed.task), preserved);
  const legacyCutoff = failureAt(reopened, legacy.id);
  assert.ok(legacyCutoff >= beforeReopen && legacyCutoff <= Date.now());
  const stale = reopened.service.receive(message('om_restart_stale', {root: 'om_initial', source: 'platform-history',
    created: preserved}));
  assert.ok(!stale.resumed);
  const fresh = reopened.service.receive(message('om_restart_new', {root: 'om_initial', source: 'platform-history',
    created: preserved + 1}));
  assert.equal(fresh.resumed, true);
  assert.equal(fresh.task, failed.task);
});

test('a former task owner cannot recover work after the current paired owner changes', async t => {
  const f = fixture(t);
  const first = await failFirst(f);
  const cutoff = failureAt(f, first.task);
  f.config.owner = 'ou_current_owner';
  for (const sender of [baseConfig.owner, f.config.owner]) {
    const received = f.service.receive(message('om_owner_binding_' + sender, {root: 'om_initial', sender,
      created: cutoff + 1, text: 'Try to resume the old owner task'}));
    assert.ok(!received.resumed);
    assert.ok(!received.queued);
    assert.equal(f.store.task(first.task).state, 'failed');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 1);
  }
});

test('timeout alerts address the human initiator in the original topic and send the owner one minimal durable DM', async t => {
  const f = fixture(t, {runner: async (task, kind, prompt, options) => {
    options.onSession('timeout-session'); throw timeout();
  }});
  const original = message('om_timeout_request', {sender: baseConfig.owner, text: 'REQUEST_BODY_SHOULD_NOT_ENTER_OWNER_DM'});
  const assigned = f.service.receive(original);
  await f.service.tick();
  await settle(f.service);
  assert.equal(f.store.task(assigned.task).state, 'failed');
  assert.equal(f.store.one('SELECT state FROM jobs').state, 'failed');
  assert.equal(f.store.nextJob(), undefined);
  const topic = f.store.one("SELECT * FROM outbox WHERE chat=? AND body LIKE '%超时%'", original.chat);
  assert.ok(topic);
  assert.equal(topic.root, original.id);
  assert.ok(topic.body.includes(`<at user_id="${original.sender}">`));
  assert.match(topic.body, /核对/);
  assert.match(topic.body, /@|提及|新指令|新消息/);
  const privateAlerts = f.store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'");
  assert.equal(privateAlerts.length, 1);
  assert.equal(privateAlerts[0].chat, baseConfig.owner);
  assert.ok(privateAlerts[0].body.includes(assigned.task));
  assert.match(privateAlerts[0].body, /超时/);
  assert.ok(!privateAlerts[0].body.includes('REQUEST_BODY_SHOULD_NOT_ENTER_OWNER_DM'));
  assert.ok(!privateAlerts[0].body.includes('RAW_ERROR_MUST_NOT_ENTER_OWNER_DM'));
  for (const emoji of ['OK', 'OnIt', 'Typing']) assert.equal(f.own.get(original.id + ':' + emoji)?.length || 0, 0);
  const ids = f.store.all('SELECT id FROM outbox').map(x => x.id);
  await f.service.tick(); await settle(f.service);
  assert.deepEqual(f.store.all('SELECT id FROM outbox').map(x => x.id), ids);
});

test('Baymax keeps timeouts clear and the paired notice private',async t=>{
  const f=fixture(t,{config:{replyTone:'baymax'},runner:async()=>{throw timeout();}});
  const original=message('om_tone_timeout');
  const {task}=f.service.receive(original);
  await f.service.tick();await settle(f.service);
  const notices=f.store.all("SELECT * FROM outbox WHERE body LIKE '%超时%'");
  assert.equal(notices.length,2);
  for(const notice of notices){
    assert.ok(notice.body.includes(task));
    assert.match(notice.body,/我还没拿到完整结果/);
    assert.match(notice.body,/核对进度/);
    assert.doesNotMatch(notice.body,/●|RAW_ERROR|Original authorized request/);
  }
  assert.equal(notices.find(n=>n.chat===original.chat).root,original.id);
  assert.equal(notices.find(n=>n.receive_id_type==='open_id').chat,baseConfig.owner);
  assert.equal(f.store.nextJob(),undefined);
});

test('private timeout produces only its original private-topic notice without a duplicate owner DM', async t => {
  const f = fixture(t, {config: {chatId: 'oc_private', chatType: 'p2p'}, runner: async () => { throw timeout(); }});
  const e = message('om_private_timeout', {chat: 'oc_private', chatType: 'p2p', mentioned: false});
  const assigned = f.service.receive(e);
  await f.service.tick(); await settle(f.service);
  const notifications = f.store.all("SELECT * FROM outbox WHERE body LIKE '%超时%'");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].chat, e.chat);
  assert.equal(notifications[0].root, e.id);
  assert.equal(f.store.one("SELECT COUNT(*) n FROM outbox WHERE receive_id_type='open_id'").n, 0);
  assert.equal(f.store.task(assigned.task).state, 'failed');
});

test('owner timeout DM is deliverable while the original-topic notice waits for reaction cleanup', async t => {
  const f = fixture(t, {runner: async () => { throw timeout(); }});
  let releaseCleanup;
  const cleanup = new Promise(resolve => { releaseCleanup = resolve; });
  const remove = f.transport.removeReaction;
  try {
    f.service.receive(message('om_delayed_cleanup'));
    await f.service.reactions.flush();
    f.transport.removeReaction = async (...args) => { await cleanup; return remove(...args); };
    await f.service.tick();
    await new Promise(resolve => setImmediate(resolve));
    const topic = f.store.one("SELECT * FROM outbox WHERE chat=? AND body LIKE '%超时%'", baseConfig.chatId);
    const owner = f.store.one("SELECT * FROM outbox WHERE receive_id_type='open_id'");
    assert.ok(topic.reaction_job);
    assert.ok(topic.reaction_deadline > Date.now());
    assert.equal(topic.state, 'pending');
    assert.equal(owner.reaction_job, null);
    assert.equal(owner.state, 'sent');
    assert.equal(f.sent.filter(out => out.receive_id_type === 'open_id').length, 1);
    assert.ok(!f.sent.some(out => out.id === topic.id));
    releaseCleanup();
    await settle(f.service);
    assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?', topic.id).state, 'sent');
    assert.equal(f.sent.filter(out => out.id === topic.id).length, 1);
    assert.equal(f.sent.filter(out => out.receive_id_type === 'open_id').length, 1);
  } finally { releaseCleanup(); }
});

test('feedback delivery failure persists timeout notices across restart without changing task state or replaying work', async t => {
  const root = mkdtempSync(join(tmpdir(), 'collab-task-recovery-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const path = join(root, 'state.sqlite');
  let modelCalls = 0;
  const transport = {send: async () => { throw Error('notification delivery unavailable'); }};
  const first = fixture(t, {path, transport, runner: async (task, kind, prompt, options) => {
    modelCalls++; options.onSession('timeout-session'); throw timeout();
  }});
  const assigned = first.service.receive(message('om_persistent_timeout'));
  await first.service.tick(); await settle(first.service);
  const notices = first.store.all("SELECT id,chat,root,body,receive_id_type FROM outbox WHERE body LIKE '%超时%' ORDER BY rowid");
  assert.equal(notices.length, 2);
  assert.equal(first.store.task(assigned.task).state, 'failed');
  assert.equal(first.store.task(assigned.task).session, 'timeout-session');
  await first.close();
  const restarted = fixture(t, {path, transport, runner: async () => { modelCalls++; throw Error('must not retry'); }});
  assert.equal(restarted.store.recover(), 0);
  await restarted.service.tick(); await settle(restarted.service);
  assert.equal(modelCalls, 1);
  assert.equal(restarted.store.task(assigned.task).state, 'failed');
  assert.equal(restarted.store.task(assigned.task).session, 'timeout-session');
  assert.deepEqual(restarted.store.all("SELECT id,chat,root,body,receive_id_type FROM outbox WHERE body LIKE '%超时%' ORDER BY rowid"), notices);
});
