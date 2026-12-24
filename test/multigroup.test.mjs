import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GroupRouter} from '../lib/group-router.mjs';
import {Feishu} from '../lib/feishu.mjs';

const groupA = 'oc_first';
const groupB = 'oc_second';
const invite = 'oc_invited';
const third = 'oc_third';
const appId = 'cli_app';
const owner = 'ou_owner';
const firstThread = '10000000-0000-0000-0000-000000000001';
const secondThread = '10000000-0000-0000-0000-000000000002';
const config = {appId, owner, botId: 'ou_bot', project: '/tmp', runtime: 'codex',
  chatId: groupA, chatIds: [groupA, groupB]};

function message(chat, fields = {}) {
  return {app: appId, chat, id: 'om_same', sender: 'ou_kyle', senderType: 'user',
    chatType: 'group', mentioned: true, text: '测试', ...fields};
}

function harness(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'collab-multigroup-'));
  const joined = new Map([[groupA, {name:'原群',external:false}], [groupB, {name:'新群',external:false}]]);
  const sent = [];
  const prompts = [];
  const deleted = [];
  let listeners = 0;
  const transport = {
    joinedChats: async () => new Map(joined),
    listen() { listeners++; },
    send: async out => { sent.push(out); return 'om_sent_' + sent.length; },
    forGroup(chat) {
      return {
        send: async out => {
          if (out.receive_id_type !== 'open_id') assert.equal(out.chat, chat);
          return transport.send(out);
        },
        bots: async () => [],
        announcement: async scope => {
          assert.equal(scope, chat);
          return {text: '公告_' + chat, revision: '1', source: 'test'};
        },
        topicContext: async () => ({available: true, items: []}),
        replay: async scope => {
          assert.equal(scope, chat);
          return {items: [], complete: true};
        },
      };
    },
  };
  const router = new GroupRouter({config: {...config}, root, transport,
    saveConfig() {},
    deleteThreads: async (_, ids, checkpoint) => { deleted.push(...ids); checkpoint([]); },
    runner: async (task, kind, prompt, options) => {
      prompts.push({prompt, chat: options.config.chatId, resumed: task.session});
      const session = options.config.chatId === groupA ? firstThread : secondThread;
      options.onSession(session);
      return {session, text: JSON.stringify({reply: '测试完成', next: null})};
    }, ...extra});
  t.after(async () => {
    await router.stop();
    rmSync(root, {recursive: true, force: true});
  });
  return {router, joined, sent, prompts, deleted, transport, listeners: () => listeners};
}

test('one listener: both groups reply in their own thread and resume only their own Codex context', async t => {
  const {router, prompts, sent, listeners} = harness(t);
  await router.start();
  assert.equal(listeners(), 1);
  const a = router.groups.get(groupA);
  const b = router.groups.get(groupB);
  for (const [chat, secret] of [[groupA, 'context-A-only'], [groupB, 'context-B-only']]) {
    router.route(message(chat, {sender: owner, text: secret}));
    await router.groups.get(chat).service.tick();
    await router.groups.get(chat).service.flush();
  }
  for (const [chat, native] of [[groupA, firstThread], [groupB, secondThread]]) {
    router.route(message(chat, {sender: owner, id: 'om_follow', root: 'om_same', text: '继续'}));
    await router.groups.get(chat).service.tick();
    await router.groups.get(chat).service.flush();
    assert.equal(prompts.find(row => row.chat === chat && row.resumed).resumed, native);
  }
  assert.equal(a.store.all('SELECT id FROM tasks').length, 1);
  assert.equal(b.store.all('SELECT id FROM tasks').length, 1);
  for (const {chat, prompt} of prompts) {
    assert.ok(prompt.includes(chat === groupA ? 'context-A-only' : 'context-B-only'));
    assert.ok(!prompt.includes(chat === groupA ? 'context-B-only' : 'context-A-only'));
  }
  assert.deepEqual(sent.filter(row => row.body === '测试完成').map(row => [row.chat, row.root]),
    [[groupA, 'om_same'], [groupB, 'om_same'], [groupA, 'om_same'], [groupB, 'om_same']]);
});

test('external groups require the paired owner in a DM even if the owner invited the bot', async t => {
  const {router, joined, sent} = harness(t);
  await router.start();
  joined.set(invite, {name:'外部群', external:true});
  await router.membership('joined', {chat_id: invite, operator_id: {open_id: owner}, external:false});
  assert.equal(router.groups.has(invite), false);
  assert.equal(router.route(message(invite)), undefined);
  const code = router.registry.get(invite).code;
  assert.equal(sent.filter(out => out.chat === owner && out.body.includes(code)).length, 1);
  await router.membership('joined', {chat_id: invite, operator_id: {open_id: 'ou_kyle'}});
  assert.equal(sent.filter(out => out.chat === owner && out.body.includes(code)).length, 1);
  for (const attempt of [message('oc_dm', {chatType: 'p2p'}), message(invite, {sender: owner})]) {
    await router.route({...attempt, text: '/enable-group ' + code});
    assert.equal(router.groups.has(invite), false);
  }
  await router.route(message('oc_dm', {chatType: 'p2p', sender: owner, text: '/enable-group ' + code}));
  assert.equal(router.groups.has(invite), true);
  const total = sent.length;
  await router.reconcile();
  assert.equal(router.groups.has(invite), true);
  assert.equal(sent.length, total);
});

test('live and offline internal invitations need no approval and keep independent scopes', async t => {
  const {router, joined, sent} = harness(t);
  joined.set(invite, {name:'断线期间加入', external:false});
  await router.start();
  joined.set(third, {name:'同事邀请', external:false});
  await router.membership('joined', {chat_id:third, operator_id:{open_id:'ou_kyle'}});
  const since=router.registry.get(third).since;
  await router.reconcile();
  await router.membership('joined', {chat_id:third, operator_id:{open_id:owner}});
  assert.equal(router.registry.get(third).since,since);
  assert.equal(sent.length,0);
  assert.equal(router.collaborationGroups(groupA).find(g=>g.chat===third).name,'同事邀请');
  for(const chat of [invite,third]){
    assert.equal(router.registry.get(chat).status,'active');
    assert.ok(router.route(message(chat)).queued);
  }
  const ids=[invite,third].map(chat=>router.groups.get(chat).store.one('SELECT id FROM tasks').id);
  assert.notEqual(...ids);
});

test('missing flags require approval, later verified internal status recovers unless denied', async t => {
  const {router, joined, sent} = harness(t);
  await router.start();
  joined.set(invite,{name:'未知'});
  joined.set(third,{name:'错误类型',external:'false'});
  await router.reconcile();
  await router.reconcile();
  assert.equal(sent.length,2);
  const code=router.registry.get(invite).code;
  const rejected=router.registry.get(third).code;
  assert.ok(code&&rejected);
  await router.route(message('oc_dm',{chatType:'p2p',sender:owner,text:'/deny-group '+rejected}));
  joined.set(invite,{name:'已核实',external:false});
  joined.set(third,{name:'已拒绝',external:false});
  await router.reconcile();
  await router.membership('joined',{chat_id:third,operator_id:{open_id:owner}});
  await router.route(message('oc_dm',{chatType:'p2p',sender:owner,text:'/deny-group '+code}));
  assert.equal(router.registry.get(invite).status,'active');
  assert.equal(router.registry.get(third).status,'denied');
  assert.equal(router.groups.has(third),false);
});

test('an auto-enabled group changing to external is parked until approved',async t=>{
  const {router,joined,sent}=harness(t);
  joined.set(invite,{name:'协作群',external:false});
  await router.start();
  const other=router.groups.get(groupA);
  const service=router.groups.get(invite).service;
  joined.set(invite,{name:'协作群',external:true});
  await router.reconcile();await router.reconcile();
  assert.equal(service.enabled,false);
  assert.equal(router.groups.has(invite),false);
  assert.equal(router.route(message(invite)),undefined);
  assert.equal(router.groups.get(groupA),other);
  assert.ok(existsSync(router.path(invite)));
  assert.equal(sent.length,1);
  const code=router.registry.get(invite).code;
  await router.route(message('oc_dm',{chatType:'p2p',sender:owner,text:'/enable-group '+code}));
  await router.reconcile();
  assert.ok(router.groups.get(invite).service.enabled);
});

test('joined group pages preserve boolean flags and exclude private chats',async()=>{
  const f=Object.create(Feishu.prototype);
  f.client={im:{chat:{list:async({params})=>({code:0,data:params.page_token?{
    items:[{chat_id:groupB,external:true},{chat_id:third,external:'false'},{chat_id:'oc_dm',chat_mode:'p2p',external:false},
      {chat_id:invite,external:true}],has_more:false
  }:{items:[{chat_id:groupA,name:'话题',chat_mode:'topic',external:false},{chat_id:invite,external:false}],has_more:true,page_token:'next'}})}}};
  const groups=await f.joinedChats();
  assert.deepEqual(groups.get(groupA),{name:'话题',external:false});
  assert.equal(groups.get(groupB).external,true);
  assert.equal(groups.get(third).external,null);
  assert.equal(groups.get(invite).external,null);
  assert.equal(groups.has('oc_dm'),false);
});

test('a failed membership listing retains data; completed removal erases only its files and Codex threads', async t => {
  const {router, joined, deleted, transport} = harness(t);
  await router.start();
  for (const chat of [groupA, groupB]) {
    router.route(message(chat, {sender: owner}));
    await router.groups.get(chat).service.tick();
  }
  joined.delete(groupA);
  const list = transport.joinedChats;
  transport.joinedChats = async () => { throw Error('incomplete list'); };
  await assert.rejects(router.reconcile(), /incomplete/);
  assert.ok(existsSync(router.path(groupA)));
  transport.joinedChats = list;
  await router.reconcile();
  assert.deepEqual(deleted, [firstThread]);
  assert.equal(router.groups.has(groupA), false);
  assert.equal(router.registry.get(groupA), undefined);
  for (const suffix of ['', '-wal', '-shm', '-journal']) assert.ok(!existsSync(router.path(groupA) + suffix));
  assert.ok(existsSync(router.path(groupB)));
  assert.equal(router.groups.get(groupB).store.all('SELECT session FROM tasks')[0].session, secondThread);
  joined.set(groupA, {name:'原群重新邀请', external:true});
  await router.reconcile();
  assert.equal(router.registry.get(groupA).status, 'pending');
  assert.equal(router.groups.has(groupA), false);
  const code=router.registry.get(groupA).code;
  await router.route(message('oc_dm',{chatType:'p2p',sender:owner,text:'/enable-group '+code}));
  assert.equal(router.groups.get(groupA).store.all('SELECT id FROM tasks').length, 0);
  assert.equal(router.route(message(groupA, {created: 1})).ignored, 'before-group-activation');
});

test('a removal aborts the running job and retries yet-to-be-deleted threads on restart', async t => {
  let started, active;
  const ready = new Promise(resolve => { started = resolve; });
  const {router, joined, sent} = harness(t, {
    runner: async (_, __, ___, {onSession, signal}) => {
      onSession(secondThread);
      started();
      await new Promise(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', resolve, {once: true});
      });
      active = signal.aborted;
      throw Error('cancelled');
    },
    deleteThreads: async () => { throw Error('temporary failure'); },
  });
  await router.start();
  router.route(message(groupB, {sender: owner}));
  router.run(groupB, '任务', service => service.tick());
  await ready;
  const beforeRemoval = sent.length;
  joined.delete(groupB);
  const removal = router.membership('left', {chat_id: groupB});
  assert.equal(router.route(message(groupB)).ignored, true);
  await assert.rejects(removal, /temporary/);
  assert.equal(active, true);
  assert.equal(sent.length, beforeRemoval);
  assert.ok(!existsSync(router.path(groupB)));
  assert.deepEqual(router.registry.get(groupB), {status: 'purging', sessions: [secondThread]});

  const resumed = new GroupRouter({config: router.config, root: router.root, transport: router.transport,
    saveConfig() {}, deleteThreads: async (_, ids) => { assert.deepEqual(ids, [secondThread]); }});
  t.after(() => resumed.stop());
  await resumed.start();
  assert.equal(resumed.registry.get(groupB), undefined);
  assert.ok(!existsSync(resumed.path(groupB)));
});

test('the background timer starts a fourth group job while earlier groups are idle or blocked', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  const {router, joined, prompts, sent} = harness(t);
  joined.set(invite, {name:'第三群',external:false});
  joined.set(third, {name:'第四群',external:false});
  await router.start();
  for (const chat of [invite, third]) {
    await router.membership('joined', {chat_id: chat, operator_id: {open_id: owner}});
  }
  router.route(message(invite));
  const blocked = router.groups.get(invite).store;
  blocked.run("UPDATE tasks SET state='failed'");
  router.route(message(third));

  t.mock.timers.tick(2000);
  await Promise.all([...router.groups.values()].flatMap(group => [...group.pending.values()]));
  await router.groups.get(third).service.flush();
  assert.deepEqual(prompts.map(row => row.chat), [third]);
  assert.equal(router.groups.get(third).store.one('SELECT state FROM jobs').state, 'done');
  assert.ok(sent.some(out => out.chat === third && out.body === '测试完成'));
  assert.equal(blocked.one('SELECT state FROM jobs').state, 'pending');
});

test('busy groups take turns across timer ticks without exceeding the global concurrency limit', async t => {
  t.mock.timers.enable({apis: ['setInterval']});
  const started = [];
  const releases = [];
  let running = 0;
  let peak = 0;
  const {router, joined} = harness(t, {
    config: {...config, maxConcurrency: 2},
    runner: async (_, __, ___, {config: scoped, signal, onSession}) => {
      started.push(scoped.chatId);
      running++;
      peak = Math.max(peak, running);
      await new Promise(resolve => {
        releases.push(resolve);
        signal.addEventListener('abort', resolve, {once: true});
      });
      running--;
      const session = `10000000-0000-0000-0000-${String(started.length).padStart(12, '0')}`;
      onSession(session);
      return {session, text: JSON.stringify({reply: '完成', next: null})};
    },
  });
  joined.set(invite, {name:'第三群',external:false});
  joined.set(third, {name:'第四群',external:false});
  await router.start();
  for (const chat of [invite, third]) {
    await router.membership('joined', {chat_id: chat, operator_id: {open_id: owner}});
  }
  await Promise.all([...router.groups.values()].flatMap(group => [...group.pending.values()]));
  for (const chat of [groupA, groupB, invite, third]) {
    router.route(message(chat));
    router.route(message(chat, {id: 'om_follow', root: 'om_same', text: '第二个回合'}));
  }
  for (let round = 0; round < 4; round++) {
    t.mock.timers.tick(2000);
    // Let announcement refresh and the mock model runner start.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(running, 2);
    const snapshot = [...router.groups.values()].flatMap(group => [...group.pending.values()]);
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(running, 2);
    releases.splice(0).forEach(release => release());
    await Promise.all(snapshot);
  }
  assert.deepEqual(started, [groupA, groupB, invite, third, groupA, groupB, invite, third]);
  assert.equal(peak, 2);
  for (const {store} of router.groups.values()) {
    assert.equal(store.one("SELECT count(*) n FROM jobs WHERE state='done'").n, 2);
  }
});
