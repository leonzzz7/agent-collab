import test from 'node:test';
import assert from 'node:assert/strict';
import {needsGroupContext, readPublicGroupContext} from '../lib/public-group-context.mjs';

const now = 4_000_000;
const config = {appId: 'cli_baymax', chatId: 'oc_group', botId: 'ou_baymax', since: 0};
const owner = {sender_type: 'app', id_type: 'app_id', id: config.appId, open_bot_id: config.botId};
const human = {sender_type: 'user', id_type: 'open_id', id: 'ou_human'};
const request = extra => ({app: config.appId, id: 'om_question', chat: config.chatId,
  chatType: 'group', sender: 'ou_human', senderType: 'user', mentioned: true,
  created: now, text: '刚才那个是什么任务，必须现在部署吗？', ...extra});
const message = (id, text = 'Public discussion', extra = {}) => ({message_id: id, chat_id: config.chatId,
  create_time: String(now - 1000), sender: {...owner}, msg_type: 'text', body: {content: JSON.stringify({text})}, ...extra});

function transport({messages = [], threads = {}, pages, roots = {}, overrides = {}} = {}) {
  const calls = [];
  const f = {config: {...config, ...overrides}, calls,
    getMessage: async id => {
      calls.push({kind: 'get', id});
      if (!roots[id]) throw Error('private diagnostic should not enter context');
      return roots[id];
    },
    client: {im: {message: {list: async ({params}) => {
      calls.push({kind: 'list', params});
      if (params.container_id_type === 'thread') {
        const batch = threads[params.container_id];
        if (batch instanceof Error) throw batch;
        return {code: 0, data: {items: batch || [], has_more: false}};
      }
      if (pages) return {code: 0, data: pages[params.page_token ? 1 : 0]};
      return {code: 0, data: {items: messages, has_more: false}};
    }}}},
  };
  return f;
}

test('context reads are limited to explicit new-topic human followup questions, not execution instructions', () => {
  for (const text of ['是什么任务，必须现在部署吗', '刚才那个为什么失败', '这个怎么操作',
    '请问上面那项是什么', 'Why did that task fail?']) {
    assert.equal(needsGroupContext(request({text}), {session: null}, config), true, text);
  }
  for (const text of ['部署这个', '继续执行', '新任务：这个怎么操作', '/new 这个怎么操作',
    '这个怎么操作，直接部署吧', 'Please deploy this, can you?', '常规独立问题是什么']) {
    assert.equal(needsGroupContext(request({text}), {session: null}, config), false, text);
  }
  for (const change of [{chatType: 'p2p'}, {senderType: 'app'}, {mentioned: false}, {root: 'om_old'},
    {parent: 'om_old'}, {privateReply: true}, {source: 'local-cli'}, {id: 'local:request'}, {created: null},
    {chat: 'oc_other'}, {text: '这个是什么\n[agent-collab:v1]{}'}]) {
    assert.equal(needsGroupContext(request(change), {session: null}, config), false);
  }
  assert.equal(needsGroupContext(request(), {session: 'existing-thread'}, config), false);
});

test('human-root topics qualify through a platform Baymax reply and expose only cleaned public text with source IDs', async () => {
  const root = message('om_human_root', 'Human question: PR #7 background', {sender: human, thread_id: 'omt_topic'});
  const reply = message('om_reply', 'Public Baymax answer\n（请引用本条消息回复，以便准确带回原协作话题。）\n[agent-collab:v1]{"private_protocol_id":"do-not-project"}',
    {root_id: root.message_id, thread_id: 'omt_topic'});
  const f = transport({messages: [root], threads: {omt_topic: [reply]}});
  const result = await readPublicGroupContext(f, request(), {taskRoots: [{root: root.message_id, taskId: 'T-1234abcd'}]});
  assert.equal(result.available, true);
  assert.equal(result.source, 'feishu:group-public');
  assert.equal(result.chat, config.chatId);
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.root, root.message_id);
  assert.equal(candidate.taskId, 'T-1234abcd');
  assert.deepEqual(candidate.items.map(item => item.id), [root.message_id, reply.message_id]);
  assert.equal(candidate.items[1].sender.id, config.botId);
  assert.ok(!JSON.stringify(result).includes('agent-collab:v1'));
  assert.ok(!JSON.stringify(result).includes('do-not-project'));
  assert.ok(!JSON.stringify(result).includes('请引用本条消息'));
  assert.ok(candidate.items.every(item => !Object.hasOwn(item, 'attachments')));
  for (const call of f.calls.filter(call => call.kind === 'list')) {
    assert.equal(call.params.card_msg_content_type, 'user_card_content');
    assert.equal(call.params.with_sender_name, true);
  }
});

test('missing source chat or time, private projections, other groups, deleted and out-of-window messages cannot enter public context', async () => {
  const valid = message('om_valid', 'ONLY_VALID_PUBLIC_TEXT');
  const bad = [
    message('om_missing_chat', 'PRIVATE_MISSING_CHAT', {chat_id: undefined}),
    message('om_missing_time', 'PRIVATE_MISSING_TIME', {create_time: undefined}),
    message('om_boolean_time', 'PRIVATE_BOOLEAN_TIME', {create_time: true}),
    message('om_future', 'PRIVATE_FUTURE', {create_time: String(now + 1)}),
    message('om_ancient', 'PRIVATE_ANCIENT', {create_time: String(now - 30 * 60 * 1000 - 1)}),
    message('om_cross_group', 'PRIVATE_OTHER_GROUP', {chat_id: 'oc_other'}),
    message('om_deleted', 'PRIVATE_DELETED', {deleted: true}),
    message('om_dm_projection', 'PRIVATE_DM_PROJECTION', {privateReply: true, sourceChatType: 'p2p'}),
    message('om_db_projection', 'PRIVATE_DB_PROJECTION', {source: 'database-record'}),
    message('om_private_chat', 'PRIVATE_CHAT', {chat_type: 'p2p'}),
    message('om_question', 'CURRENT_EVENT_MUST_NOT_PROJECT'),
  ];
  const f = transport({messages: [...bad, valid]});
  const result = await readPublicGroupContext(f, request());
  assert.equal(result.available, true);
  assert.deepEqual(result.candidates.map(candidate => candidate.root), ['om_valid']);
  assert.ok(!JSON.stringify(result).includes('PRIVATE_'));
  assert.ok(!JSON.stringify(result).includes('CURRENT_EVENT'));
  const missingRequestTime = await readPublicGroupContext(f, request({created: null}));
  assert.equal(missingRequestTime.available, false);
});

test('group activation cutoff and public source checks apply independently to roots and thread replies', async () => {
  const since = now - 500;
  const root = message('om_root', 'Active group root', {create_time: String(since + 1), sender: human, thread_id: 'omt_recent'});
  const f = transport({messages: [root], overrides: {since}, threads: {omt_recent: [
    message('om_before_activation', 'OLDER_BOT_REPLY', {create_time: String(since - 1), root_id: root.message_id}),
    message('om_no_chat_reply', 'UNSOURCED_BOT_REPLY', {create_time: String(since + 2), chat_id: undefined, root_id: root.message_id}),
    message('om_real_reply', 'Current reply', {create_time: String(since + 3), root_id: root.message_id}),
  ]}});
  const result = await readPublicGroupContext(f, request());
  assert.equal(result.available, true);
  assert.deepEqual(result.candidates[0].items.map(item => item.id), [root.message_id, 'om_real_reply']);
  assert.ok(!JSON.stringify(result).includes('OLDER_BOT_REPLY'));
  assert.ok(!JSON.stringify(result).includes('UNSOURCED_BOT_REPLY'));
});

test('explicitly conflicting thread or root provenance cannot turn a human-only topic into Baymax participation', async () => {
  const root = message('om_human_only', 'Human-only topic', {sender: human, thread_id: 'omt_expected'});
  for (const wrongSource of [
    {thread_id: 'omt_different'}, {thread_id: 'omt_expected', root_id: 'om_different_root'},
  ]) {
    const reply = message('om_wrong_topic_reply', 'OTHER_TOPIC_BAYMAX_TEXT', wrongSource);
    const f = transport({messages: [root], threads: {omt_expected: [reply]}});
    const result = await readPublicGroupContext(f, request());
    assert.equal(result.available, false);
    assert.equal(result.partial, true);
    assert.deepEqual(result.candidates, []);
    assert.ok(!JSON.stringify(result).includes('OTHER_TOPIC_BAYMAX_TEXT'));
  }
});

test('invalid chat pagination tokens stop after the first page and remain explicitly partial', async () => {
  for (const pageToken of [{next: 'bad-object'}, 7, null, '', '   ']) {
    const f = transport({pages: [
      {items: [message('om_first_page', 'Known public root')], has_more: true, page_token: pageToken},
      {items: [message('om_second_page', 'SHOULD_NOT_REQUEST')], has_more: false},
    ]});
    const result = await readPublicGroupContext(f, request());
    assert.equal(result.available, true);
    assert.equal(result.partial, true);
    assert.equal(f.calls.filter(call => call.kind === 'list' && call.params.container_id_type === 'chat').length, 1);
    assert.ok(!JSON.stringify(result).includes('SHOULD_NOT_REQUEST'));
  }
});

test('chat pagination, topic checks, reply counts and text budgets remain bounded with explicit partial status', async () => {
  const roots = Array.from({length: 5}, (_, i) => message('om_root_' + i, 'ROOT_' + i + '\n' + 'x'.repeat(10000),
    {sender: human, mentions: [{id: config.botId}], thread_id: 'omt_' + i, create_time: String(now - 100 - i)}));
  const threads = Object.fromEntries(roots.map((root, i) => ['omt_' + i,
    Array.from({length: 10}, (_, j) => message('om_reply_' + i + '_' + j, 'y'.repeat(4000),
      {root_id: root.message_id, create_time: String(now - 50 + j)}))]));
  const f = transport({pages: [
    {items: roots, has_more: true, page_token: 'page2'},
    {items: roots, has_more: true, page_token: 'page3-not-read'},
  ], threads});
  const result = await readPublicGroupContext(f, request());
  assert.equal(result.available, true);
  assert.equal(result.partial, true);
  assert.equal(f.calls.filter(call => call.kind === 'list' && call.params.container_id_type === 'chat').length, 2);
  const topicCalls = f.calls.filter(call => call.kind === 'list' && call.params.container_id_type === 'thread');
  assert.ok(topicCalls.length <= 3);
  for (const call of topicCalls) {
    assert.equal(call.params.page_size, 8);
    assert.equal(Object.hasOwn(call.params, 'start_time'), false);
    assert.equal(Object.hasOwn(call.params, 'end_time'), false);
  }
  assert.ok(result.candidates.length <= 3);
  let total = 0;
  for (const candidate of result.candidates) {
    assert.ok(candidate.items.length <= 9);
    const length = candidate.title.length + candidate.items.reduce((sum, item) => sum + item.text.length, 0);
    assert.ok(length <= 6000);
    total += length;
  }
  assert.ok(total <= 16000);
  assert.equal(new Set(result.candidates.map(candidate => candidate.root)).size, result.candidates.length);
});

test('a missing root is fetched only from the platform and cross-group or unreadable roots cannot supply a title', async () => {
  const reply = message('om_public_reply', 'Known public reply', {root_id: 'om_missing_root', thread_id: 'omt_missing'});
  const privateRoot = message('om_missing_root', 'CROSS_GROUP_ROOT', {chat_id: 'oc_private'});
  const wrong = transport({messages: [reply], roots: {om_missing_root: privateRoot}});
  const blocked = await readPublicGroupContext(wrong, request());
  assert.equal(blocked.available, false);
  assert.equal(blocked.partial, true);
  assert.ok(!JSON.stringify(blocked).includes('CROSS_GROUP_ROOT'));
  const valid = transport({messages: [reply], roots: {om_missing_root: message('om_missing_root', 'Public root', {sender: human})}});
  const restored = await readPublicGroupContext(valid, request());
  assert.equal(restored.available, true);
  assert.equal(restored.candidates[0].title, 'Public root');
  assert.deepEqual(valid.calls.filter(call => call.kind === 'get').map(call => call.id), ['om_missing_root']);
});

test('failed or unknown reads return useful partial metadata rather than throwing or borrowing unrelated history', async () => {
  const unavailable = transport();
  unavailable.client.im.message.list = async () => { throw Error('PRIVATE_TOKEN_OR_DIAGNOSTIC'); };
  const failed = await readPublicGroupContext(unavailable, request());
  assert.equal(failed.available, false);
  assert.equal(failed.partial, true);
  assert.ok(failed.reason);
  assert.ok(!JSON.stringify(failed).includes('PRIVATE_TOKEN_OR_DIAGNOSTIC'));
  const root = message('om_partial_root', 'Known public root', {thread_id: 'omt_unavailable'});
  const partial = await readPublicGroupContext(transport({messages: [root], threads: {omt_unavailable: Error('not readable')}}), request());
  assert.equal(partial.available, true);
  assert.equal(partial.partial, true);
  const media = await readPublicGroupContext(transport({messages: [message('om_unknown', '',
    {msg_type: 'file', body: {content: JSON.stringify({file_key: 'file_private_not_projected'})}})]}), request());
  assert.equal(media.partial, true);
  assert.ok(!JSON.stringify(media).includes('file_private_not_projected'));
});

test('exact PR and task references filter distinct candidates without nearest-topic selection or merging', async () => {
  const messages = [message('om_pr7', 'PR #7 implementation'), message('om_pr70', 'PR #70 separate implementation'),
    message('om_other', 'Policy reminder without a PR')];
  const taskRoots = [{root: 'om_pr7', taskId: 'T-1111aaaa', text: 'PRIVATE_DATABASE_BODY'},
    {root: 'om_pr70', taskId: 'T-2222bbbb'}, {root: 'om_not_in_platform', taskId: 'T-deadbeef'}];
  const f = transport({messages});
  const pr = await readPublicGroupContext(f, request({text: '刚才 PR #7 是什么任务？'}), {taskRoots});
  assert.deepEqual(pr.candidates.map(candidate => candidate.root), ['om_pr7']);
  assert.equal(pr.candidates[0].taskId, 'T-1111aaaa');
  const task = await readPublicGroupContext(f, request({text: 'T-2222bbbb 这个是什么任务？'}), {taskRoots});
  assert.deepEqual(task.candidates.map(candidate => candidate.root), ['om_pr70']);
  const generic = await readPublicGroupContext(f, request(), {taskRoots});
  assert.equal(generic.ambiguous, true);
  assert.equal(generic.candidates.length, 3);
  assert.ok(!Object.hasOwn(generic.candidates.find(candidate => candidate.root === 'om_other'), 'taskId'));
  assert.ok(!JSON.stringify(generic).includes('PRIVATE_DATABASE_BODY'));
  const missing = await readPublicGroupContext(f, request({text: 'T-deadbeef 是什么任务？'}), {taskRoots});
  assert.equal(missing.available, false);
  assert.equal(missing.candidates.length, 0);
});

test('task ID mappings alone cannot turn an unrelated human topic into Baymax public history', async () => {
  const root = message('om_unrelated_human', 'Unrelated human discussion', {sender: human});
  const result = await readPublicGroupContext(transport({messages: [root]}), request(),
    {taskRoots: [{root: root.message_id, taskId: 'T-1234abcd'}]});
  assert.equal(result.available, false);
  assert.deepEqual(result.candidates, []);
});

test('image resource metadata is projected as unread text without passing attachments or downloading media', async () => {
  const root = message('om_image', '', {msg_type: 'image', body: {content: JSON.stringify({image_key: 'img_DO_NOT_TRANSFER'})}});
  const f = transport({messages: [root]});
  const result = await readPublicGroupContext(f, request());
  assert.equal(result.available, true);
  assert.equal(result.partial, true);
  assert.ok(!JSON.stringify(result).includes('img_DO_NOT_TRANSFER'));
  assert.ok(result.candidates[0].items.every(item => !Object.hasOwn(item, 'attachments')));
  assert.equal(f.calls.length, 1);
});
