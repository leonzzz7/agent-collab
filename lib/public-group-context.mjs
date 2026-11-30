import {messageContent} from './message-content.mjs';

const readParams = {card_msg_content_type: 'user_card_content', with_sender_name: true};
const windowMs = 30 * 60 * 1000;
const topicLimit = 3;
const topicTextLimit = 6000;
const totalTextLimit = 16000;
const validId = id => typeof id === 'string' && /^om_[\w-]+$/.test(id);
const time = value => ['string', 'number'].includes(typeof value) && Number.isSafeInteger(Number(value))
  && Number(value) > 0 ? Number(value) : null;

export function needsGroupContext(event, task, config = {}) {
  if (!event || !task || task.session || event.chatType !== 'group' || event.chat !== config.chatId
    || (config.appId && event.app !== config.appId) || event.senderType !== 'user' || !event.mentioned
    || event.root || event.parent || event.privateReply || event.sourceChat || !validId(event.id)
    || !time(event.created) || ['local-cli', 'owner-confirmation', 'coordinator-child-completed'].includes(event.source)) return false;
  const text = typeof event.text === 'string' ? event.text.trim() : '';
  if (!text || text.includes('[agent-collab:v1]') || /^(?:\/|新任务\s*[：:]|创建任务\s*[：:])/.test(text)) return false;
  if (/^(?:部署|发布|执行|继续|重试|删除|修改|帮我|请(?!问))/.test(text)
    || /^(?:(?:please\s+)?(?:deploy|release|run|execute|continue|retry|delete|modify)\b|new task\s*:)/i.test(text)
    || /(?:继续执行|继续部署|直接部署|立即执行|帮我执行|帮我部署)/.test(text)
    || /(?:^|[，,。；;！!\n])\s*(?:直接|立即|马上)?(?:部署|发布|执行|删除|修改|重试)/.test(text)) return false;
  const reference = /(?:这个|那个|这项|那项|这件|那件|刚才|之前|前面|上面|上述|是什么任务|这是什么|那是什么)/.test(text)
    || /\b(?:this|that|previous|earlier|above)\b/i.test(text);
  const question = /(?:什么|为什么|为何|怎么|如何|哪[个项]|是否|必须|需要|[吗呢？?])/.test(text)
    || /\b(?:what|why|how|which|must|should|can)\b/i.test(text);
  return reference && question;
}

function publicMessage(message, chat, from, to) {
  const created = time(message?.create_time);
  return !!message && validId(message.message_id) && message.chat_id === chat && created !== null
    && created >= from && created <= to && !message.deleted
    && !message.privateReply && !message.sourceChat && !message.sourceChatType
    && (!message.chat_type || message.chat_type === 'group') && message.chatType !== 'p2p'
    && (!message.source || message.source === 'feishu:group-public');
}

function ownMessage(message, config) {
  const sender = message.sender;
  if (!['app', 'bot'].includes(sender?.sender_type)) return false;
  return sender.open_bot_id === config.botId
    || (sender.id_type !== 'app_id' && sender.id === config.botId)
    || (config.appId && sender.id_type === 'app_id' && sender.id === config.appId);
}

function addressed(message, botId) {
  return (Array.isArray(message.mentions) ? message.mentions : [])
    .some(mention => mention && (typeof mention.id === 'string' ? mention.id : mention.id?.open_id) === botId);
}

function project(message, botId) {
  let parsed;
  try { parsed = messageContent(message.msg_type, message.body?.content, message.mentions, botId); }
  catch { parsed = {text: '[公开消息正文不可读]', attachments: [], partial: true}; }
  let text = parsed.text;
  const protocol = text.indexOf('[agent-collab:v1]');
  if (protocol >= 0) text = text.slice(0, protocol);
  for (const footer of [
    '（请引用本条消息回复，以便准确带回原协作话题。）',
    '（非协议参与者请引用本条消息，一次性给出最终文字答复，不发过程确认。）',
  ]) text = text.replaceAll(footer, '');
  for (const attachment of parsed.attachments) {
    text = text.replaceAll(`[图片：${attachment.key}]`, '[图片，未读取]')
      .replaceAll(`[媒体：${attachment.key}]`, '[媒体，未读取]');
  }
  const sender = message.sender || {};
  return {item: {id: message.message_id,
    sender: {id: sender.open_bot_id || sender.id || null,
      idType: sender.open_bot_id ? 'open_id' : sender.id_type || null,
      type: sender.sender_type || 'unknown'},
    type: message.msg_type || 'unknown', text: text.trim(), created: Number(message.create_time)},
  partial: parsed.partial || parsed.attachments.length > 0 || !sender.id};
}

function references(text) {
  const tasks = new Set((text.match(/\bT-[a-zA-Z0-9-]+\b/g) || []));
  const prs = new Set([...text.matchAll(/\bPR\s*#\s*(\d+)\b/gi)].map(match => match[1]));
  return {tasks, prs};
}

function hasPr(text, prs) {
  return [...prs].some(pr => new RegExp(`(?:\\bPR\\s*#\\s*${pr}\\b|/pull/${pr}(?!\\d))`, 'i').test(text));
}

// Platform reads only. taskRoots contains root/task IDs, never stored chat text.
// The bounded candidates remain separate; their order is not task selection.
export async function readPublicGroupContext(transport, event, {taskRoots = []} = {}) {
  const config = transport?.config || {}, chat = config.chatId, to = time(event?.created);
  const base = {available: false, partial: false, source: 'feishu:group-public', chat, candidates: []};
  if (!chat || !/^ou_[\w-]+$/.test(config.botId || '') || event?.chat !== chat || event?.chatType !== 'group' || !to) {
    return {...base, reason: '缺少可核验的同群消息或请求时间，未读取公开上下文。'};
  }
  const from = Math.max(to - windowMs, time(config.since) || 0);
  const response = {...base, window: {from, to}};
  if (from > to) return {...response, reason: '请求早于该群启用时间，未读取公开上下文。'};
  const excluded = new Set([event.id, event.root, event.parent].filter(Boolean));
  const mapping = new Map();
  for (const row of Array.isArray(taskRoots) ? taskRoots : []) {
    const taskId = row?.taskId || row?.task;
    if (validId(row?.root) && typeof taskId === 'string' && /^T-[\w-]+$/.test(taskId) && !mapping.has(row.root)) mapping.set(row.root, taskId);
  }
  const query = references(typeof event.text === 'string' ? event.text : '');
  const records = new Map();
  let pageToken;
  const tokens = new Set();
  try {
    for (let page = 0; page < 2; page++) {
      const params = {container_id_type: 'chat', container_id: chat, page_size: 50,
        sort_type: 'ByCreateTimeDesc', start_time: String(Math.floor(from / 1000)),
        end_time: String(Math.ceil(to / 1000)), ...readParams,
        ...(pageToken ? {page_token: pageToken} : {})};
      const result = await transport.client.im.message.list({params});
      if (result.code !== 0 || !Array.isArray(result.data?.items) || typeof result.data.has_more !== 'boolean') throw Error();
      if (result.data.items.length > 50) response.partial = true;
      for (const message of result.data.items.slice(0, 50)) {
        if (!publicMessage(message, chat, from, to)) {
          if (!message?.chat_id || !time(message?.create_time)) response.partial = true;
          continue;
        }
        const root = message.root_id || message.message_id;
        if (!validId(root) || excluded.has(root) || excluded.has(message.message_id)) continue;
        let record = records.get(root);
        if (!record) { record = {root, messages: [], latest: 0, own: false}; records.set(root, record); }
        record.messages.push(message);
        record.latest = Math.max(record.latest, Number(message.create_time));
        record.own ||= ownMessage(message, config);
        if (message.message_id === root) record.message = message;
        if (message.thread_id) record.thread = message.thread_id;
      }
      if (!result.data.has_more) break;
      pageToken = result.data.page_token;
      if (typeof pageToken !== 'string' || !pageToken.trim() || tokens.has(pageToken) || page === 1) { response.partial = true; break; }
      tokens.add(pageToken);
    }
  } catch { response.partial = true; }
  let eligible = [...records.values()];
  if (query.tasks.size) eligible = eligible.filter(record => query.tasks.has(mapping.get(record.root)));
  const priority = record => {
    if (query.prs.size && hasPr(record.messages.map(message => project(message, config.botId).item.text).join('\n'), query.prs)) return -1;
    return mapping.has(record.root) ? 0 : record.own ? 1 : 2;
  };
  eligible.sort((a, b) => priority(a) - priority(b) || b.latest - a.latest);
  if (eligible.length > topicLimit) response.partial = true;
  let totalRemaining = totalTextLimit;
  for (const record of eligible.slice(0, topicLimit)) {
    let root = record.message, topicPartial = false;
    if (!root) {
      try { root = await transport.getMessage(record.root); }
      catch { response.partial = true; continue; }
    }
    if (root.message_id !== record.root || !publicMessage(root, chat, from, to)) { response.partial = true; continue; }
    const messages = new Map([[root.message_id, root]]);
    for (const message of record.messages) messages.set(message.message_id, message);
    const thread = root.thread_id || record.thread;
    if (thread) {
      try {
        const result = await transport.client.im.message.list({params: {container_id_type: 'thread', container_id: thread,
          page_size: 8, sort_type: 'ByCreateTimeDesc', ...readParams}});
        if (result.code !== 0 || !Array.isArray(result.data?.items) || typeof result.data.has_more !== 'boolean') throw Error();
        topicPartial ||= result.data.has_more || result.data.items.length > 8;
        for (const message of result.data.items.slice(0, 8)) {
          if (!message?.chat_id || !time(message?.create_time)) topicPartial = true;
          if ((message?.thread_id && message.thread_id !== thread)
            || (message?.root_id && message.root_id !== record.root)) { topicPartial = true; continue; }
          if (publicMessage(message, chat, from, to) && !excluded.has(message.message_id)) messages.set(message.message_id, message);
        }
      } catch { topicPartial = true; }
    }
    if (![...messages.values()].some(message => ownMessage(message, config) || addressed(message, config.botId))) {
      response.partial ||= topicPartial;
      continue;
    }
    const publicItems = [...messages.values()].sort((a, b) => Number(a.create_time) - Number(b.create_time));
    topicPartial ||= publicItems.filter(message => message.message_id !== root.message_id).length > 8;
    const chosen = [root, ...publicItems.filter(message => message.message_id !== root.message_id).slice(-8)];
    const projections = chosen.map(message => project(message, config.botId));
    topicPartial ||= projections.some(item => item.partial);
    const fullText = projections.map(value => value.item.text).join('\n');
    if (query.prs.size && !hasPr(fullText, query.prs)) { response.partial ||= topicPartial; continue; }
    let title = projections[0].item.text.split('\n')[0].slice(0, 120) || '公开话题';
    title = title.slice(0, totalRemaining);
    let topicRemaining = Math.min(topicTextLimit, totalRemaining) - title.length;
    totalRemaining -= title.length;
    const items = [];
    for (const projected of projections) {
      const limit = Math.max(0, Math.min(topicRemaining, totalRemaining));
      const text = projected.item.text.slice(0, limit);
      if (text.length !== projected.item.text.length) topicPartial = true;
      if (text) items.push({...projected.item, text});
      topicRemaining -= text.length; totalRemaining -= text.length;
    }
    if (items.length) response.candidates.push({root: record.root, title,
      ...(mapping.has(record.root) ? {taskId: mapping.get(record.root)} : {}),
      source: 'feishu:group-public', chat, partial: topicPartial, items});
    response.partial ||= topicPartial;
    if (totalRemaining <= 0) { response.partial = true; break; }
  }
  response.available = response.candidates.length > 0;
  response.ambiguous = response.candidates.length > 1;
  response.reason = response.available
    ? (response.partial ? '仅返回有界的同群公开片段，未选择或合并具体任务。' : '候选来自同群公开消息，尚未选择具体任务。')
    : '有界范围内未找到可核验且匹配的 Baymax 公开话题，请补充任务编号或引用原消息。';
  return response;
}
