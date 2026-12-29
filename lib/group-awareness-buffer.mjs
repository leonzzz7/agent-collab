// Ephemeral input to a future group-awareness pipeline. The caller authenticates
// platform events and decides what to do with them; this buffer never routes,
// sends, calls a model, or writes message contents to persistent storage.
const appId = value => typeof value === 'string' && /^cli_[\w-]+$/.test(value);
const chatId = value => typeof value === 'string' && /^oc_[\w-]+$/.test(value);
const messageId = value => typeof value === 'string' && /^om_[\w-]+$/.test(value);
const memberId = value => typeof value === 'string' && /^ou_[\w-]+$/.test(value);
const threadId = value => typeof value === 'string' && /^omt_[\w-]+$/.test(value);
const optional = (value, check) => value == null || check(value);
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const futureSkewMs = 30000;

function project(event, source, maxText, publicText) {
  if (!event || typeof event !== 'object' || Array.isArray(event)
      || !appId(event.app) || !chatId(event.chat) || event.chatType !== 'group'
      || !messageId(event.id) || !memberId(event.sender)
      || !['user', 'app'].includes(event.senderType)
      || !optional(event.root, messageId) || !optional(event.parent, messageId)
      || !optional(event.thread, threadId) || !positiveInt(event.created)
      || typeof publicText !== 'string' || typeof event.mentioned !== 'boolean'
      || (event.mentions != null && !Array.isArray(event.mentions))
      || (event.attachments != null && !Array.isArray(event.attachments))
      || (event.contentPartial != null && typeof event.contentPartial !== 'boolean')
      || (event.revision != null && !positiveInt(event.revision))
      || event.privateReply || event.sourceChat || event.sourceChatType
      || (event.source != null && event.source !== source)) return null;
  const mentions = [];
  let partial = event.contentPartial === true || (event.attachments?.length || 0) > 0;
  for (const mention of event.mentions || []) {
    if (!mention || typeof mention !== 'object' || !memberId(mention.id)
        || (mention.name != null && typeof mention.name !== 'string')) {
      partial = true;
      continue;
    }
    if (mentions.length >= 50) { partial = true; break; }
    mentions.push({id: mention.id, name: (mention.name || '').slice(0, 120)});
  }
  // Attachments are deliberately not fetched or exposed. The marker indicates
  // that a consumer cannot infer the complete contents from this projection.
  // normalize() may expand hidden card panels. Callers must independently
  // project the platform's visible public content before passing publicText.
  const protocol = /(?:^|\n)\[agent-collab:v1\]/.exec(publicText);
  if (protocol) { publicText = publicText.slice(0, protocol.index); partial = true; }
  publicText = publicText.replace(/\[(图片|媒体)：[^\]]*\]/g, '[附件，未读取]');
  const text = publicText.slice(0, maxText);
  if (text.length !== publicText.length) partial = true;
  return {app: event.app, chat: event.chat, id: event.id,
    root: event.root || null, parent: event.parent || null, thread: event.thread || null,
    sender: event.sender, senderType: event.senderType, created: event.created,
    text, mentions, mentioned: event.mentioned, partial, sources: [source],
    ...(event.revision != null ? {revision:event.revision} : {})};
}

const scopeKey = (app, chat) => `${app}\u0000${chat}`;
const messageKey = (app, id) => `${app}\u0000${id}`;

export class GroupAwarenessBuffer {
  constructor({ttlMs = 30 * 60 * 1000, capacity = 200, maxGroups = 128,
    maxText = 4000, clock = Date.now} = {}) {
    if (![ttlMs, capacity, maxGroups, maxText].every(positiveInt) || typeof clock !== 'function') {
      throw Error('无效的群上下文缓存配置');
    }
    Object.assign(this, {ttlMs, capacity, maxGroups, maxText, clock});
    this.scopes = new Map();
    this.tombstones = new Map();
    // Excessive verified deletions fail closed for the whole group until all
    // discarded tombstones would have expired; this bounds memory without
    // making deleted contents eligible for replay.
    this.sealed = new Map();
    // Prevent a platform ID from being rebound to a different chat while it is
    // retained; scope is always part of reads and removals.
    this.index = new Map();
    // Expire even when a quiet group receives no further events. A minute is
    // the maximum cleanup delay; stop() must also be called on service exit.
    this.timer = setInterval(() => this.prune(), Math.max(10, Math.min(ttlMs, 60000)));
    this.timer.unref?.();
  }

  hasScope(key) { return this.scopes.has(key) || this.tombstones.has(key) || this.sealed.has(key); }
  scopeCount() { return new Set([...this.scopes.keys(), ...this.tombstones.keys(), ...this.sealed.keys()]).size; }

  prune(now = this.clock()) {
    if (!positiveInt(now)) throw Error('无效的缓存时间');
    for (const [key, rows] of this.scopes) {
      for (const [id, row] of rows) {
        if (row.created < now - this.ttlMs) {
          rows.delete(id);
          this.index.delete(messageKey(row.app, id));
        }
      }
      if (!rows.size) this.scopes.delete(key);
    }
    for (const [key, deleted] of this.tombstones) {
      for (const [id, entry] of deleted) {
        if (entry.until <= now) { deleted.delete(id); this.index.delete(messageKey(entry.app, id)); }
      }
      if (!deleted.size) this.tombstones.delete(key);
    }
    for (const [key, until] of this.sealed) if (until <= now) this.sealed.delete(key);
  }

  // source and publicText are provided by the trusted caller; publicText must
  // be independently projected from visible platform content, not event.text.
  // Differing versions must use update() after a verified platform re-read.
  put(event, {source, publicText} = {}) {
    if (!['platform-event', 'platform-history'].includes(source)) return {accepted: false, reason: 'source'};
    const row = project(event, source, this.maxText, publicText), now = this.clock();
    if (!row || !positiveInt(now)) return {accepted: false, reason: 'invalid'};
    this.prune(now);
    if (row.created < now - this.ttlMs || row.created > now + futureSkewMs) return {accepted: false, reason: 'time'};
    const key = scopeKey(row.app, row.chat), index = messageKey(row.app, row.id);
    const owner = this.index.get(index);
    if (owner && owner !== key) return {accepted: false, reason: 'cross-chat-id'};
    if (this.sealed.has(key)) return {accepted: false, reason: 'deletion-capacity'};
    if (this.tombstones.get(key)?.has(row.id)) return {accepted: false, reason: 'deleted'};
    let rows = this.scopes.get(key);
    if (!this.hasScope(key) && this.scopeCount() >= this.maxGroups) return {accepted: false, reason: 'group-capacity'};
    const old = rows?.get(row.id);
    if (old) {
      if (old.sender !== row.sender || old.senderType !== row.senderType || old.created !== row.created
          || old.text !== row.text || (old.root && row.root && old.root !== row.root)
          || (old.parent && row.parent && old.parent !== row.parent)
          || (old.thread && row.thread && old.thread !== row.thread)) return {accepted: false, reason: 'conflict'};
      // Live mentions are platform receiver-local evidence, and history must
      // never erase them. Missing root/parent/thread can be filled from history.
      const live = source === 'platform-event' ? row : old;
      const hasLive = source === 'platform-event' || old.sources.includes('platform-event');
      Object.assign(old, {root: old.root || row.root, parent: old.parent || row.parent,
        thread: old.thread || row.thread,
        mentions: hasLive ? live.mentions : row.mentions,
        mentioned: hasLive ? live.mentioned : row.mentioned,
        partial: old.partial || row.partial,
        sources: [...new Set([...old.sources, source])]});
      if(row.revision && (!old.revision || row.revision>old.revision))old.revision=row.revision;
      return {accepted: true, duplicate: true};
    }
    if (!rows) { rows = new Map(); this.scopes.set(key, rows); }
    rows.set(row.id, row); this.index.set(index, key);
    if (rows.size > this.capacity) {
      const oldest = [...rows.values()].sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))[0];
      rows.delete(oldest.id); this.index.delete(messageKey(oldest.app, oldest.id));
    }
    return {accepted: rows.has(row.id), ...(rows.has(row.id) ? {} : {reason: 'capacity'})};
  }

  // A caller must obtain a fresh platform read before invoking update(). A
  // monotonic revision is required so an older read cannot undo a newer one.
  update(event, {revision, publicText} = {}) {
    if (!positiveInt(revision)) return {accepted: false, reason: 'revision'};
    const row = project({...event, source: 'platform-read'}, 'platform-read', this.maxText, publicText);
    const now = this.clock();
    if (!row || !positiveInt(now)) return {accepted: false, reason: 'invalid'};
    this.prune(now);
    const key = scopeKey(row.app, row.chat), old = this.scopes.get(key)?.get(row.id);
    if (!old || this.index.get(messageKey(row.app, row.id)) !== key) return {accepted: false, reason: 'missing'};
    if (!positiveInt(old.revision)) return {accepted: false, reason: 'unknown-revision'};
    if (old.sender !== row.sender || old.senderType !== row.senderType || old.created !== row.created
        || (old.root && row.root && old.root !== row.root)
        || (old.parent && row.parent && old.parent !== row.parent)
        || (old.thread && row.thread && old.thread !== row.thread)
        || revision <= (old.revision || 0)) return {accepted: false, reason: 'conflict'};
    row.root ||= old.root; row.parent ||= old.parent; row.thread ||= old.thread;
    row.revision = revision;
    // A prior live @ belongs to the old version. A history read may omit
    // mention metadata, so it cannot establish recipient evidence after edit.
    row.mentions = []; row.mentioned = false; row.partial = true;
    row.sources = ['platform-read'];
    this.scopes.get(key).set(row.id, row);
    return {accepted: true};
  }

  // Only call after independently verifying a platform deletion. An unknown
  // ID may also be tombstoned so a delayed first history delivery is blocked.
  // false means no tombstone was installed; the caller must not replay it.
  remove({app, chat, id, verifiedDeleted} = {}) {
    if (!appId(app) || !chatId(chat) || !messageId(id) || verifiedDeleted !== true) return false;
    const now = this.clock(); if (!positiveInt(now)) return false;
    this.prune(now);
    const key = scopeKey(app, chat), index = messageKey(app, id), owner = this.index.get(index);
    if (owner && owner !== key) return false;
    if (!this.hasScope(key) && this.scopeCount() >= this.maxGroups) return false;
    if (this.sealed.has(key)) { this.sealed.set(key, now + this.ttlMs + futureSkewMs + 1); return true; }
    const rows = this.scopes.get(key);
    rows?.delete(id);
    if (rows && !rows.size) this.scopes.delete(key);
    let deleted = this.tombstones.get(key);
    if (!deleted) { deleted = new Map(); this.tombstones.set(key, deleted); }
    if (!deleted.has(id) && deleted.size >= this.capacity) {
      // We cannot safely evict a still-live tombstone. Drop this group's cache
      // and block future inserts until all its deletions have expired instead.
      for (const old of this.scopes.get(key)?.values() || []) this.index.delete(messageKey(app, old.id));
      for (const old of deleted.keys()) this.index.delete(messageKey(app, old));
      this.index.delete(index);
      this.scopes.delete(key); this.tombstones.delete(key); this.sealed.set(key, now + this.ttlMs + futureSkewMs + 1);
      return true;
    }
    deleted.set(id, {app, until: now + this.ttlMs + futureSkewMs + 1}); this.index.set(index, key);
    return true;
  }

  clear({app, chat} = {}) {
    if (!appId(app) || !chatId(chat)) return false;
    const key = scopeKey(app, chat), rows = this.scopes.get(key), deleted = this.tombstones.get(key);
    if (!this.hasScope(key)) return false;
    for (const row of rows?.values() || []) this.index.delete(messageKey(app, row.id));
    for (const id of deleted?.keys() || []) this.index.delete(messageKey(app, id));
    this.scopes.delete(key); this.tombstones.delete(key); this.sealed.delete(key);
    return true;
  }

  stop() {
    clearInterval(this.timer);
    this.scopes.clear(); this.tombstones.clear(); this.sealed.clear(); this.index.clear();
  }

  snapshot({app, chat, before, after = 0} = {}) {
    if (!appId(app) || !chatId(chat) || !positiveInt(before) || !Number.isSafeInteger(after) || after < 0 || after > before) {
      throw Error('无效的群上下文范围');
    }
    this.prune();
    return [...(this.scopes.get(scopeKey(app, chat))?.values() || [])]
      .filter(row => row.created >= after && row.created <= before)
      .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
      .map(row => structuredClone(row));
  }
}
