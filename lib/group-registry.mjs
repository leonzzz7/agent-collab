import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

export const validChat = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]+$/.test(id);

export function databasePath(root, primary, chat) {
  if (!validChat(chat)) throw Error('无效群 ID');
  return chat === primary ? join(root, 'state.sqlite') : join(root, 'groups', chat, 'state.sqlite');
}

export class GroupRegistry {
  constructor(root, config) {
    this.path = join(root, 'groups.json');
    const seeds = config.chatIds || [config.chatId];
    if (!Array.isArray(seeds) || !seeds.length || !seeds.every(validChat)
      || !seeds.includes(config.chatId)) throw Error('chatIds 必须包含原绑定群及有效的群 ID');
    if (existsSync(this.path)) {
      this.state = JSON.parse(readFileSync(this.path, 'utf8'));
      if (this.state.version !== 1 || this.state.primary !== config.chatId
        || !this.state.groups || Array.isArray(this.state.groups)) throw Error('协作群登记文件无效');
      for (const [chat, entry] of this.entries()) {
        if (!validChat(chat) || !['active', 'pending', 'denied', 'purging'].includes(entry?.status)) {
          throw Error('协作群状态无效');
        }
      }
    } else {
      this.state = {version: 1, primary: config.chatId, groups: {}};
      for (const chat of seeds) {
        this.state.groups[chat] = {status: 'active', since: chat === config.chatId ? 0 : Date.now()};
      }
      mkdirSync(root, {recursive: true, mode: 0o700});
      this.save();
    }
  }

  entries() { return Object.entries(this.state.groups); }
  get(chat) { return this.state.groups[chat]; }

  set(chat, record) {
    if (!validChat(chat)) throw Error('无效群 ID');
    if (record) this.state.groups[chat] = record;
    else delete this.state.groups[chat];
    this.save();
  }

  discover(chat) {
    const record = {status: 'pending', code: randomBytes(8).toString('hex'), notified: false};
    this.set(chat, record);
    return record;
  }

  save() {
    const staging = this.path + '.new';
    writeFileSync(staging, JSON.stringify(this.state, null, 2) + '\n', {mode: 0o600});
    renameSync(staging, this.path);
  }
}
