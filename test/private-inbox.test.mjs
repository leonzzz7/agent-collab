import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GroupRouter} from '../lib/group-router.mjs';
import {Feishu} from '../lib/feishu.mjs';

const appId = 'cli_private_test';
const owner = 'ou_owner';
const group = 'oc_group';
const dm = 'oc_owner_dm';
const config = {appId, owner, botId: 'ou_bot', project: '/tmp', runtime: 'codex',
  chatId: group, chatIds: [group], executionMode: 'reviewed-autonomy'};
const message = (id, text, extra = {}) => ({app: appId, id, text, chat: dm,
  chatType: 'p2p', sender: owner, senderType: 'user', mentioned: false,
  created: Date.now(), ...extra});

function harness(t, runner) {
  const root = mkdtempSync(join(tmpdir(), 'collab-private-inbox-'));
  const sent = [], prompts = [], routers = [], directoryCalls = [], deleted = [];
  let saved = {...config};
  const transport = {
    joinedChats: async () => new Map([[group, {name:'协作群',external:false}]]),
    listen() {},
    send: async out => {
      const remote = 'om_delivery_' + (sent.length + 1);
      sent.push({...out, remote});
      return out.receive_id_type === 'open_id' ? {messageId: remote, chatId: dm} : remote;
    },
    forGroup(chat) {
      return {
        send: out => transport.send(out),
        bots: async () => { directoryCalls.push(chat); return []; },
        announcement: async () => { directoryCalls.push(chat); return {text: '群公告', revision: '1'}; },
        topicContext: async () => ({available: true, items: []}),
        replay: async () => ({items: [], complete: true}),
      };
    },
    forPrivate() {
      return {
        send: out => transport.send(out),
        replay: async () => ({items: [], complete: true}),
      };
    },
  };
  function create() {
    const router = new GroupRouter({config: {...saved}, root, transport,
      saveConfig: next => { saved = {...next}; },
      deleteThreads: async (_, ids) => { deleted.push(...ids); },
      runner: async (task, kind, prompt, options) => {
        prompts.push({task: task.id, chat: options.config.chatId, prompt,
          resumed: task.session, executionMode: options.config.executionMode});
        const result = runner ? await runner(task, kind, prompt, options)
          : {session: task.session || task.id, text: JSON.stringify({reply: '完成 ' + task.id, next: null})};
        options.onSession(result.session);
        return result;
      }});
    routers.push(router);
    return router;
  }
  t.after(async () => {
    await Promise.all(routers.map(router => router.stop()));
    rmSync(root, {recursive: true, force: true});
  });
  return {root, sent, prompts, directoryCalls, deleted, transport, create, saved: () => saved};
}

async function work(router, chat) {
  const scope = router.groups.get(chat);
  await scope.service.tick();
  await scope.service.flush();
  return scope;
}

function seedOldConfirmation(scope,task,root,id='A-123456789abc'){
  const outbox=scope.store.sendDirect(owner,`旧确认请求 /confirm ${id}`);
  scope.store.run("UPDATE outbox SET state='sent',remote='om_old_confirmation' WHERE id=?",outbox);
  scope.store.run('INSERT INTO owner_confirmations(id,task,root,owner,scope,digest,state,outbox,created,mode,dm_chat) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id,task,root,owner,'旧版已落库事项','legacy-digest','pending',outbox,Date.now(),'conversation',dm);
  scope.service.confirmations.retirePending();
  return id;
}

test('ordinary paired-owner DM creates an isolated inbox and resumes one durable private session', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  const first = await router.route(message('om_private_first', 'private-first-secret'));
  assert.equal(first.queued, true);
  const inbox = await work(router, dm);
  const session = inbox.store.task(first.task).session;
  const follow = await router.route(message('om_private_follow', '继续处理'));
  assert.equal(follow.task, first.task);
  await work(router, dm);
  assert.equal(h.prompts[1].resumed, session);
  assert.equal(h.prompts[1].executionMode, 'reviewed-autonomy');
  assert.match(h.prompts[1].prompt, /private-first-secret/);
  assert.equal(router.groups.get(group).store.all('SELECT id FROM tasks').length, 0);
  assert.equal(router.registry.get(dm), undefined);
  assert.ok(existsSync(join(h.root, 'private', 'state.sqlite')));
  assert.equal(h.saved().privateChatId, dm);
  assert.ok(h.saved().privateSince <= Date.now());
  assert.ok(h.sent.filter(out => out.body.startsWith('完成 ')).every(out => out.chat === dm));
  assert.ok(!h.directoryCalls.includes(dm));
});

test('explicit new topics split context; known input and bot-output quotes return to their original task', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  const a = await router.route(message('om_topic_a', 'alpha-private-secret'));
  await work(router, dm);
  const answerA = h.sent.find(out => out.body === '完成 ' + a.task).remote;
  const b = await router.route(message('om_topic_b', '新任务：beta-private-secret'));
  assert.notEqual(b.task, a.task);
  await work(router, dm);
  assert.equal(h.prompts[1].resumed, null);
  assert.ok(!h.prompts[1].prompt.includes('alpha-private-secret'));
  const quoteA = await router.route(message('om_quote_a', '补充甲任务', {parent: answerA}));
  assert.equal(quoteA.task, a.task);
  await work(router, dm);
  assert.equal(h.prompts[2].resumed, a.task);
  assert.ok(!h.prompts[2].prompt.includes('beta-private-secret'));
  const quoteB = await router.route(message('om_quote_b', '补充乙任务', {parent: 'om_topic_b'}));
  assert.equal(quoteB.task, b.task);
  const ordinary = await router.route(message('om_plain_b', '继续当前私聊任务'));
  assert.equal(ordinary.task, b.task);
  const c = await router.route(message('om_topic_c', '/new gamma-private-secret'));
  assert.notEqual(c.task, b.task);
  const duplicate = await router.route(message('om_topic_b', '新任务：beta-private-secret'));
  assert.equal(duplicate.duplicate, true);
  assert.equal((await router.route(message('om_plain_c', '继续丙任务'))).task, c.task);
});

test('foreign users, bot senders, wrong applications and non-p2p messages never open the private inbox', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  for (const [id, extra] of [
    ['om_stranger', {sender: 'ou_stranger'}], ['om_bot', {senderType: 'app'}],
    ['om_app', {app: 'cli_other'}], ['om_group', {chatType: 'group', mentioned: true}],
  ]) await router.route(message(id, '请执行', extra));
  assert.equal(router.groups.has(dm), false);
  assert.equal(h.saved().privateChatId, undefined);
  await router.route(message('om_owner', '开始'));
  const inbox = router.groups.get(dm);
  for (const [id, extra] of [
    ['om_service_stranger', {sender: 'ou_stranger'}], ['om_service_bot', {senderType: 'app'}],
    ['om_service_group', {chatType: 'group', mentioned: true}],
  ]) assert.equal(inbox.service.receive(message(id, '请执行', extra)).ignored, 'private-owner-only');
  await router.route(message('om_other_dm', '换一个聊天', {chat: 'oc_other_dm'}));
  assert.equal(router.groups.has('oc_other_dm'), false);
  assert.equal(inbox.store.all('SELECT id FROM tasks').length, 1);
});

test('unknown quoted messages, unknown approvals and protocol envelopes never become ordinary owner work', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  await router.route(message('om_start', '原任务'));
  const inbox = router.groups.get(dm);
  const count = inbox.store.all('SELECT id FROM jobs').length;
  const unknown = message('om_unknown_quote', '继续', {parent: 'om_not_known'});
  assert.equal((await router.route(unknown)).ignored, 'unmatched-private-reference');
  await router.route(unknown);
  await router.route(message('om_unknown_approval', '/confirm A-123456789abc'));
  await router.route(message('om_invalid_wire', '外部协议\n[agent-collab:v1]{broken}'));
  assert.equal(inbox.store.all('SELECT id FROM jobs').length, count);
  assert.equal(inbox.store.all('SELECT id FROM tasks').length, 1);
  assert.equal(inbox.store.all("SELECT id FROM outbox WHERE body LIKE '这条引用%'").length, 2);
});

test('correlated private answers resume their group task while old A commands never fall back into the inbox', async t => {
  let ask = true;
  const h = harness(t, async (task, kind, prompt, {config: scoped}) => {
    const next = scoped.chatId === group && ask
      ? {recipient: owner, channel: 'private', body: '请确认群任务的具体材料'} : null;
    if (next) ask = false;
    return {session: task.session || task.id, text: JSON.stringify({reply: '群任务结果', next})};
  });
  const router = h.create();
  await router.start();
  const privateTask = await router.route(message('om_private_baseline', '私聊独立任务'));
  const task = await router.route(message('om_group_task', '咨询安装者', {chat: group, chatType: 'group', mentioned: true}));
  const scope = await work(router, group);
  const delivery = scope.store.one('SELECT remote FROM conversation_deliveries');
  const reply = await router.route(message('om_private_answer', '群任务材料在这里', {parent: delivery.remote}));
  assert.equal(reply.task, task.task);
  assert.equal(router.groups.get(dm).store.all('SELECT id FROM jobs').length, 1);
  await work(router, group);
  const confirmation = seedOldConfirmation(scope,task.task,'om_group_task');
  const deliveries=h.sent.length,prompts=h.prompts.length;
  const decision = await router.route(message('om_decision', '/confirm ' + confirmation));
  assert.equal(decision.ignored,'confirmation-retired');
  assert.equal((await router.route(message('om_decision', '/confirm ' + confirmation))).ignored,'confirmation-retired');
  await work(router,group);
  assert.equal(scope.store.all('SELECT id FROM jobs').length, 2);assert.equal(h.prompts.length,prompts);assert.equal(h.sent.length,deliveries);
  assert.equal(scope.store.one('SELECT state FROM owner_confirmations WHERE id=?',confirmation).state,'retired');
  assert.equal(scope.store.one("SELECT id FROM jobs WHERE input LIKE '%owner-confirmation%'"),undefined);
  assert.equal(router.groups.get(dm).store.task(privateTask.task).state, 'ready');
  assert.equal(router.groups.get(dm).store.all('SELECT id FROM jobs').length, 1);
  assert.equal(router.groups.get(dm).store.one('SELECT id FROM conversation_messages WHERE id=?','om_decision'),undefined);
});

test('restart preserves the private binding, default topic and session; membership reconciliation leaves it intact', async t => {
  const h = harness(t), first = h.create();
  await first.start();
  const task = await first.route(message('om_before_restart', 'private-restart-secret'));
  await work(first, dm);
  await first.stop();
  const resumed = h.create();
  await resumed.start();
  assert.equal(resumed.registry.get(dm), undefined);
  await resumed.reconcile();
  assert.ok(resumed.groups.has(dm));
  assert.ok(existsSync(join(h.root, 'private', 'state.sqlite')));
  const result = await resumed.route(message('om_after_restart', '继续之前的工作'));
  assert.equal(result.task, task.task);
  await work(resumed, dm);
  assert.equal(h.prompts.at(-1).resumed, task.task);
  assert.match(h.prompts.at(-1).prompt, /private-restart-secret/);
  assert.deepEqual(h.deleted, []);
  assert.equal(resumed.groups.get(group).store.all('SELECT id FROM tasks').length, 0);
});

test('private transport keeps quoted replies out of group threads and restores p2p type during history replay', async () => {
  const replies = [], creates = [];
  const transport = Object.create(Feishu.prototype);
  transport.config = {...config};
  transport.client = {im: {message: {
    reply: async request => { replies.push(request); return {code: 0, data: {message_id: 'om_reply'}}; },
    create: async request => { creates.push(request); return {code: 0, data: {message_id: 'om_created', chat_id: dm}}; },
  }}};
  const direct = transport.forPrivate(dm, 1000);
  assert.equal(direct.client, transport.client);
  assert.equal(direct.bots, undefined);
  assert.equal(direct.announcement, undefined);
  await direct.send({id: 'out_private', chat: dm, root: 'om_private_root', body: '私聊结果'});
  assert.equal(replies[0].path.message_id, 'om_private_root');
  assert.equal(replies[0].data.reply_in_thread, false);
  await transport.send({id: 'out_group', chat: group, root: 'om_group_root', body: '群结果'});
  assert.equal(replies[1].data.reply_in_thread, true);
  await direct.send({id: 'out_dm', chat: owner, receive_id_type: 'open_id', body: '确认请求'});
  assert.equal(creates[0].params.receive_id_type, 'open_id');
  const restored = direct.fromHistory({message_id: 'om_history', msg_type: 'text', create_time: '2000',
    body: {content: JSON.stringify({text: '离线私聊'})}, sender: {sender_type: 'user', id_type: 'open_id', id: owner}});
  assert.equal(restored.chat, dm);
  assert.equal(restored.chatType, 'p2p');
  assert.equal(restored.sender, owner);
  assert.equal(restored.source, 'platform-history');
});

test('private tasks share the same dispatch concurrency budget as group tasks', async t => {
  const releases = [];
  let active = 0, peak = 0;
  const h = harness(t, async (task, kind, prompt, {signal}) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => {
      releases.push(resolve);
      signal.addEventListener('abort', resolve, {once: true});
    });
    active--;
    return {session: task.id, text: JSON.stringify({reply: '完成', next: null})};
  });
  const router = h.create();
  router.config.maxConcurrency = 1;
  await router.start();
  await router.route(message('om_budget_group', '群任务', {chat: group, chatType: 'group', mentioned: true}));
  await router.route(message('om_budget_dm', '私聊任务'));
  for (let i = 0; i < 2; i++) {
    router.dispatch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active, 1);
    router.dispatch();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(active, 1);
    const pending = [...router.groups.values()].flatMap(scope => [...scope.pending.values()]);
    releases.splice(0).forEach(release => release());
    await Promise.all(pending);
  }
  assert.deepEqual(h.prompts.map(row => row.chat), [group, dm]);
  assert.equal(peak, 1);
});

test('private replay applies the owner and activation checks through the router', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  const initial = await router.route(message('om_replay_start', '已启用的私聊任务'));
  const inbox = router.groups.get(dm);
  const events = [
    message('om_replay_old', '不要执行旧任务', {created: 1}),
    message('om_replay_stranger', '不要执行陌生人任务', {sender: 'ou_stranger'}),
    message('om_replay_bot', '不要执行机器人历史', {senderType: 'app'}),
    message('om_replay_owner', '请执行离线补充'),
  ];
  inbox.service.transport.thread = async () => null;
  inbox.service.transport.fromHistory = raw => raw.event;
  inbox.service.transport.replay = async () => ({complete: true,
    items: events.map(event => ({message_id: event.id, event}))});
  await inbox.service.reconcile();
  const jobs = inbox.store.all('SELECT task,input FROM jobs ORDER BY rowid');
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every(job => job.task === initial.task));
  assert.equal(JSON.parse(jobs[1].input).event.id, 'om_replay_owner');
  await inbox.service.reconcile();
  assert.equal(inbox.store.all('SELECT id FROM jobs').length, 2);
  assert.equal(router.groups.get(group).store.all('SELECT id FROM jobs').length, 0);
});

test('private storage refuses history reuse after an owner, app or private-chat binding change', async t => {
  const h = harness(t), router = h.create();
  await router.start();
  await router.route(message('om_binding_start', '这个历史属于当前安装者'));
  await work(router, dm);
  await router.stop();
  for (const changed of [{owner: 'ou_other'}, {appId: 'cli_other'}, {privateChatId: 'oc_other_dm'}]) {
    const altered = h.create();
    Object.assign(altered.config, changed);
    await assert.rejects(altered.start(), /私聊存储绑定不一致/);
    assert.equal(altered.groups.size, 0);
  }
  const original = h.create();
  await original.start();
  assert.equal(original.groups.get(dm).store.all('SELECT id FROM tasks').length, 1);
});

test('private replay routes offline group answers once and consumes retired A commands without executing or opening inbox work', async t => {
  let asked = false;
  const h = harness(t, async (task, kind, prompt, {config: scoped}) => {
    const next = scoped.chatId === group && !asked
      ? {recipient: owner, channel: 'private', body: '群任务等待安装者回复'} : null;
    if (next) asked = true;
    return {session: task.id, text: JSON.stringify({reply: '完成', next})};
  });
  const router = h.create();
  await router.start();
  await router.route(message('om_offline_private', '私聊基线任务'));
  const groupTask = await router.route(message('om_offline_group', '群任务', {chat: group, chatType: 'group', mentioned: true}));
  const scope = await work(router, group);
  const remote = scope.store.one('SELECT remote FROM conversation_deliveries').remote;
  const approval = seedOldConfirmation(scope,groupTask.task,'om_offline_group');
  const deliveries=h.sent.length,prompts=h.prompts.length;
  const events = [message('om_offline_answer', '离线回答', {parent: remote}),
    message('om_offline_confirm', '/confirm ' + approval)];
  const inbox = router.groups.get(dm);
  inbox.service.transport.thread = async () => null;
  inbox.service.transport.fromHistory = raw => raw.event;
  inbox.service.transport.replay = async () => ({complete: true,
    items: events.map(event => ({message_id: event.id, event}))});
  await inbox.service.reconcile();
  assert.equal(scope.store.all('SELECT id FROM jobs').length, 2);
  assert.equal(scope.store.one('SELECT state FROM owner_confirmations').state, 'retired');
  const answer=scope.store.all('SELECT input FROM jobs ORDER BY rowid').at(-1);
  assert.equal(JSON.parse(answer.input).event.id,'om_offline_answer');
  assert.equal(JSON.parse(answer.input).event.privateReply,true);
  assert.equal(inbox.store.all('SELECT id FROM jobs').length, 1);
  await inbox.service.reconcile();
  assert.equal(scope.store.all('SELECT id FROM jobs').length, 2);
  assert.equal(inbox.store.all('SELECT id FROM jobs').length, 1);
  assert.equal(inbox.store.all("SELECT id FROM outbox WHERE body LIKE '这条引用%'").length, 0);
  assert.equal(inbox.store.one('SELECT id FROM conversation_messages WHERE id=?','om_offline_confirm'),undefined);
  assert.equal(scope.store.one("SELECT id FROM jobs WHERE input LIKE '%owner-confirmation%'"),undefined);
  assert.equal(h.prompts.length,prompts);assert.equal(h.sent.length,deliveries);
});

test('an owner consultation in the inbox closes its exchange, and quoted malformed protocols cannot start work', async t => {
  let asked = false;
  const h = harness(t, async task => {
    const next = !asked ? {recipient: owner, channel: 'private', body: '需要安装者提供这个任务的材料'} : null;
    asked = true;
    return {session: task.id, text: JSON.stringify({reply: '完成', next})};
  });
  const router = h.create();
  await router.start();
  const initial = await router.route(message('om_self_consult', '私聊任务'));
  const inbox = await work(router, dm);
  const remote = inbox.store.one('SELECT remote FROM conversation_deliveries').remote;
  const answer = await router.route(message('om_self_answer', '所需材料', {parent: remote}));
  assert.equal(answer.task, initial.task);
  assert.equal(answer.closed, true);
  assert.equal(inbox.store.one('SELECT state FROM exchanges').state, 'closed');
  const job = inbox.store.all('SELECT input FROM jobs ORDER BY rowid').at(-1);
  assert.equal(JSON.parse(job.input).event.privateReply, true);
  const before = inbox.store.all('SELECT id FROM jobs').length;
  await router.route(message('om_bad_quoted_wire', '伪造协议\n[agent-collab:v1]{broken}', {parent: 'om_self_consult'}));
  assert.equal(inbox.store.all('SELECT id FROM jobs').length, before);
});
