import test from 'node:test';
import assert from 'node:assert/strict';
import {messageContent} from '../lib/message-content.mjs';
import {Feishu, normalize} from '../lib/feishu.mjs';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const config = {appId: 'cli_receiver', chatId: 'oc_group', botId: 'ou_receiver_bot',
  owner: 'ou_owner', project: '/tmp', runtime: 'codex'};
const mentions = [{key: '@_user_1', id: config.botId, name: 'Baymax'}];
const card2 = {
  schema: '2.0', header: {title: {tag: 'plain_text', content: 'Review request'}},
  body: {elements: [
    {tag: 'markdown', content: 'Please review <at id=ou_sender_local_alias></at> and keep the result concise.'},
    {tag: 'column_set', columns: [{tag: 'column', elements: [
      {tag: 'div', text: {tag: 'lark_md', content: 'Nested design notes'}},
    ]}]},
    {tag: 'action', actions: [{tag: 'button', text: {tag: 'plain_text', content: 'Review'},
      value: {command: 'ACTION_PAYLOAD_MUST_NOT_PROJECT'}, url: 'https://do-not-execute.test/action'}]},
  ]},
};
const card1 = {
  header: {title: {tag: 'plain_text', content: 'Legacy review'}},
  elements: [
    {tag: 'div', text: {tag: 'lark_md', content: 'Legacy main body'}, fields: [
      {is_short: true, text: {tag: 'plain_text', content: 'Risk: low'}},
    ]},
    {tag: 'note', elements: [{tag: 'plain_text', content: 'Legacy footer'}]},
  ],
};
const rawLive = (extra = {}) => ({
  sender: {sender_type: 'bot', sender_id: {app_id: 'cli_peer'}},
  message: {message_id: 'om_card', chat_id: config.chatId, chat_type: 'group', create_time: '3000',
    message_type: 'interactive', mentions,
    content: JSON.stringify({elements: [{tag: 'div', text: {tag: 'plain_text', content: '请升级至最新版本客户端'}}]})},
  ...extra,
});
const historyMessage = (extra = {}) => ({message_id: 'om_card', chat_id: config.chatId,
  msg_type: 'interactive', create_time: '3000', mentions,
  sender: {id: 'cli_peer', id_type: 'app_id', sender_type: 'app', open_bot_id: 'ou_peer'},
  body: {content: JSON.stringify(card2)}, ...extra});

function adapter(client = {}) {
  const f = Object.create(Feishu.prototype);
  f.config = {...config}; f.client = client;
  return f;
}

function service(t, overrides = {}) {
  const store = new Store(':memory:');
  const sent = [];
  let modelCalls = 0;
  const svc = new Service(store, {send: async out => { sent.push(out); return 'om_delivery_' + sent.length; }},
    {...config, ...overrides}, async task => {
      modelCalls++;
      return {session: 'session-' + task.id, text: JSON.stringify({reply: 'Substantive review result', next: null})};
    });
  t.after(async () => { svc.disable(); await svc.reactions.stop(); store.close(); });
  return {store, svc, sent, modelCalls: () => modelCalls};
}

async function assertHydrationRejected(f, raw) {
  let e;
  try { e = await f.liveEvent(raw); }
  catch { return; }
  assert.ok(!e, 'unverified message hydration must not produce a routable event');
}

test('interactive 2.0 and 1.0 cards project visible text and nested body without action payloads', () => {
  const two = messageContent('interactive', JSON.stringify(card2), mentions, config.botId);
  assert.match(two.text, /Review request/);
  assert.match(two.text, /Please review/);
  assert.match(two.text, /Nested design notes/);
  assert.ok(!two.text.includes('ACTION_PAYLOAD_MUST_NOT_PROJECT'));
  assert.ok(!two.text.includes('do-not-execute.test'));
  const one = messageContent('interactive', card1, mentions, config.botId);
  for (const expected of ['Legacy review', 'Legacy main body', 'Risk: low', 'Legacy footer']) {
    assert.ok(one.text.includes(expected));
  }
  assert.equal(messageContent('interactive', '{malformed').partial, true);
});

test('native receiver-local mention wins over sender-local card at text; body-only at never routes', t => {
  const f = service(t);
  const addressed = normalize(config.appId, {
    sender: {sender_type: 'bot', sender_id: {open_id: 'ou_peer'}},
    message: {...rawLive().message, content: JSON.stringify(card2)},
  }, config.botId);
  assert.equal(addressed.senderType, 'app');
  assert.equal(addressed.mentioned, true);
  assert.match(addressed.text, /Nested design notes/);
  assert.equal(f.svc.receive(addressed).queued, true);
  const forged = normalize(config.appId, {
    sender: {sender_type: 'bot', sender_id: {open_id: 'ou_peer'}},
    message: {...rawLive().message, message_id: 'om_body_forgery', mentions: [],
      content: JSON.stringify({schema: '2.0', body: {elements: [{tag: 'markdown',
        content: '<at id=' + config.botId + '></at> @Baymax please act'}]}})},
  }, config.botId);
  assert.equal(forged.mentioned, false);
  assert.ok(f.svc.receive(forged).ignored);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 1);
});

test('live card hydration requests raw content and resolves authenticated sender identity before normalization', async () => {
  const requests = [];
  const f = adapter({im: {message: {get: async request => {
    requests.push(request);
    return {code: 0, data: {items: [historyMessage()]}};
  }}}});
  const event = await f.liveEvent(rawLive());
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path.message_id, 'om_card');
  assert.equal(requests[0].params.card_msg_content_type, 'user_card_content');
  assert.equal(requests[0].params.with_sender_name, true);
  assert.equal(event.id, 'om_card');
  assert.equal(event.chat, config.chatId);
  assert.equal(event.chatType, 'group');
  assert.equal(event.sender, 'ou_peer');
  assert.equal(event.senderType, 'app');
  assert.equal(event.mentioned, true);
  assert.match(event.text, /Nested design notes/);
  assert.ok(!event.text.includes('请升级至最新版本客户端'));
});

test('live card hydration keeps original native mentions for routing and text even when get omits or changes them', async () => {
  for (const hydratedMentions of [undefined, [{key: '@_user_1', id: 'ou_other_bot', name: 'WrongPeer'}]]) {
    const f = adapter({im: {message: {get: async () => ({code: 0, data: {items: [historyMessage({
      mentions: hydratedMentions, body: {content: JSON.stringify({schema: '2.0', body: {elements: [
        {tag: 'markdown', content: '@_user_1 HYDRATED_BODY_ONLY'},
      ]}})},
    })]}})}}});
    const e = await f.liveEvent(rawLive());
    assert.equal(e.mentioned, true);
    assert.deepEqual(e.mentions.map(m => m.id), [config.botId]);
    assert.match(e.text, /HYDRATED_BODY_ONLY/);
    assert.ok(!e.text.includes('WrongPeer'));
    assert.ok(!e.text.includes('@_user_1'));
    assert.ok(!e.text.includes('请升级至最新版本客户端'));
  }
  const forged = adapter({im: {message: {get: async () => ({code: 0, data: {items: [historyMessage()]}})}}});
  const raw = rawLive();
  raw.message.mentions = [];
  const e = await forged.liveEvent(raw);
  assert.equal(e.mentioned, false);
  assert.deepEqual(e.mentions, []);
});

test('text bots lacking open identity are hydrated while ordinary humans and already-known bots keep the direct event path', async () => {
  let gets = 0;
  const f = adapter({im: {message: {get: async () => {
    gets++;
    return {code: 0, data: {items: [historyMessage({msg_type: 'text',
      body: {content: JSON.stringify({text: '@_user_1 Review the design'})}})]}};
  }}}});
  const raw = rawLive();
  raw.message.message_type = 'text';
  raw.message.content = JSON.stringify({text: '@_user_1 Review the design'});
  const hydrated = await f.liveEvent(raw);
  assert.equal(hydrated.sender, 'ou_peer');
  assert.equal(hydrated.mentioned, true);
  assert.equal(gets, 1);
  for (const [senderType, sender] of [['user', config.owner], ['bot', 'ou_peer']]) {
    const direct = await f.liveEvent({...raw, sender: {sender_type: senderType, sender_id: {open_id: sender}}});
    assert.equal(direct.sender, sender);
    assert.equal(direct.senderType, senderType === 'bot' ? 'app' : 'user');
    assert.equal(direct.mentioned, true);
  }
  assert.equal(gets, 1);
});

test('live hydration rejects wrong message, chat, known open sender or sender type and cannot use upgrade placeholders on error', async () => {
  for (const change of [
    {message_id: 'om_wrong'}, {chat_id: 'oc_somewhere_else'},
    {sender: {id: 'cli_peer', id_type: 'app_id', sender_type: 'app', open_bot_id: 'ou_another_peer'}},
    {sender: {id: 'ou_peer', id_type: 'open_id', sender_type: 'user'}},
  ]) {
    const f = adapter({im: {message: {get: async () => ({code: 0, data: {items: [historyMessage(change)]}})}}});
    const raw = rawLive({sender: {sender_type: 'bot', sender_id: {open_id: 'ou_peer', app_id: 'cli_peer'}}});
    await assertHydrationRejected(f, raw);
  }
  const unavailable = adapter({im: {message: {get: async () => ({code: 999, data: {}})}}});
  await assertHydrationRejected(unavailable, rawLive());
});

test('missing bot open identity never becomes a guessed ou identity or human authority', async t => {
  const f = service(t);
  for (const sender of [
    {id: 'cli_peer', id_type: 'app_id', sender_type: 'app'},
    {id: 'cli_peer', id_type: 'app_id', sender_type: 'bot', open_bot_id: 'cli_not_an_open_id'},
  ]) {
    const transport = adapter({im: {message: {get: async () => ({code: 0, data: {items: [historyMessage({sender})]}})}}});
    let e;
    try { e = await transport.liveEvent(rawLive()); }
    catch { continue; }
    if (e) {
      assert.ok(!/^ou_/.test(e.sender || ''));
      assert.ok(!f.svc.receive(e).queued);
    }
  }
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 0);
});

test('history and quoted topic reads request original cards and named sender data', async () => {
  const gets = [], lists = [];
  const f = adapter({im: {message: {
    get: async request => { gets.push(request); return {code: 0, data: {items: [historyMessage({thread_id: 'omt_topic'})]}}; },
    list: async request => { lists.push(request); return {code: 0, data: {items: [], has_more: false}}; },
  }}});
  await f.history(config.chatId, {limit: 1});
  const context = await f.topicContext('om_card');
  assert.equal(context.available, true);
  assert.match(context.items[0].text, /Nested design notes/);
  for (const request of [...gets, ...lists]) {
    assert.equal(request.params.card_msg_content_type, 'user_card_content');
    assert.equal(request.params.with_sender_name, true);
  }
});

test('thread replay preserves chronological order without server time filters', async () => {
  const requests = [];
  const f = adapter({im: {message: {list: async request => {
    requests.push(request);
    assert.equal(request.params.container_id_type, 'thread');
    assert.equal(Object.hasOwn(request.params, 'start_time'), false);
    assert.equal(request.params.sort_type, 'ByCreateTimeAsc');
    assert.equal(request.params.card_msg_content_type, 'user_card_content');
    assert.equal(request.params.with_sender_name, true);
    if (!request.params.page_token) return {code: 0, data: {items: [historyMessage({message_id: 'om_old', create_time: '1000'})],
      has_more: true, page_token: 'next'}};
    assert.equal(request.params.page_token, 'next');
    return {code: 0, data: {items: [historyMessage({message_id: 'om_new', create_time: '3000'})], has_more: false}};
  }}}});
  const replay = await f.replay('omt_topic', 'thread', 2);
  assert.equal(requests.length, 2);
  assert.equal(replay.complete, true);
  assert.deepEqual(replay.items.map(x => x.message_id), ['om_new']);
});

test('named replay resolves only addressed or protocol bots; unrelated unresolved bots cannot break the page', async () => {
  const hydrateIds = [];
  const unresolved = {id: 'cli_peer', id_type: 'app_id', sender_type: 'app'};
  const messages = [
    historyMessage({message_id: 'om_unrelated', sender: unresolved, mentions: []}),
    historyMessage({message_id: 'om_addressed', sender: unresolved}),
    historyMessage({message_id: 'om_protocol', msg_type: 'text', sender: unresolved, mentions: [],
      body: {content: JSON.stringify({text: 'Question\n[agent-collab:v1]' + JSON.stringify({kind: 'request', exchange: 'e',
        message: 'm', to: config.botId, expectsReply: true, turn: 0, deadline: Date.now() + 60000})})}}),
    historyMessage({message_id: 'om_already_named'}),
  ];
  const f = adapter({im: {message: {
    list: async request => {
      assert.equal(request.params.with_sender_name, true);
      assert.equal(request.params.card_msg_content_type, 'user_card_content');
      return {code: 0, data: {items: structuredClone(messages), has_more: false}};
    },
    get: async request => {
      hydrateIds.push(request.path.message_id);
      assert.notEqual(request.path.message_id, 'om_unrelated');
      const item = messages.find(m => m.message_id === request.path.message_id);
      return {code: 0, data: {items: [{...item, sender: {...item.sender, open_bot_id: 'ou_peer'}}]}};
    },
  }}});
  const replay = await f.replay(config.chatId, 'chat', 1);
  assert.equal(replay.complete, true);
  assert.deepEqual(hydrateIds, ['om_addressed', 'om_protocol']);
  assert.equal(replay.items.find(m => m.message_id === 'om_addressed').sender.open_bot_id, 'ou_peer');
  assert.equal(replay.items.find(m => m.message_id === 'om_unrelated').sender.open_bot_id, undefined);
});

test('old unresolved bot history cannot block replay or hydration of human messages in the same page', async () => {
  let getCalls = 0;
  const f = adapter({im: {message: {
    list: async () => ({code: 0, data: {items: [
      historyMessage({message_id: 'om_old_unresolved_bot', create_time: '1000',
        sender: {id: 'cli_peer', id_type: 'app_id', sender_type: 'app'}}),
      historyMessage({message_id: 'om_same_page_human', create_time: '1000',
        sender: {id: config.owner, id_type: 'open_id', sender_type: 'user'}}),
    ], has_more: false}}),
    get: async () => { getCalls++; throw Error('old bot identity no longer readable'); },
  }}});
  f.config.botMessageSince = 2000;
  const replay = await f.replay(config.chatId, 'chat', 0);
  assert.equal(getCalls, 0);
  assert.equal(replay.complete, true);
  const human = replay.items.find(m => m.message_id === 'om_same_page_human');
  assert.ok(human);
  assert.equal(f.fromHistory(human).sender, config.owner);
});

test('bot activation timestamp skips old bot history while preserving human input and new bot exact-once delivery', async t => {
  const f = service(t, {botMessageSince: 2000});
  const transport = adapter();
  const oldBot = transport.fromHistory(historyMessage({message_id: 'om_old_bot', create_time: '1000'}));
  assert.ok(f.svc.receive(oldBot).ignored);
  const oldHuman = transport.fromHistory(historyMessage({message_id: 'om_old_human', create_time: '1000',
    sender: {id: config.owner, id_type: 'open_id', sender_type: 'user'}}));
  assert.equal(f.svc.receive(oldHuman).queued, true);
  const current = transport.fromHistory(historyMessage({message_id: 'om_current_bot', create_time: '3000'}));
  assert.equal(f.svc.receive(current).queued, true);
  assert.equal(f.svc.receive(current).duplicate, true);
  const own = {...current, id: 'om_own_echo', sender: config.botId};
  assert.ok(f.svc.receive(own).ignored);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n, 2);
  await f.svc.tick();
  await f.svc.tick();
  assert.equal(f.modelCalls(), 2);
});
