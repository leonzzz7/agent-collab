import {randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, rmSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {deleteCodexThreads} from './codex-bridge.mjs';
import {GroupRegistry, databasePath, validChat} from './group-registry.mjs';
import {startTaskApi} from './local-api.mjs';
import {Service} from './service.mjs';
import {AlertDuty,readAlertPolicy} from './alert-duty.mjs';
import {Store} from './store.mjs';
import {crossCandidates,publicConclusion,acceptCrossResult,cancelCrossGroup,backfillCrossLink,backfillRegistered} from './cross-group.mjs';
import {AwarenessService} from './awareness-service.mjs';
import {awarenessEnabled} from './awareness-policy.mjs';
import {admitObservation} from './group-observation.mjs';

function openGroupStore(path) {
  mkdirSync(dirname(path), {mode: 0o700, recursive: true});
  const store = new Store(path);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  }
  return store;
}

export class GroupRouter {
  constructor({config, root, transport, saveConfig, deleteThreads = deleteCodexThreads,
    runner, awarenessOptions = {}, onError = () => {}}) {
    Object.assign(this, {config, root, transport, saveConfig, deleteThreads, runner, awarenessOptions, onError});
    this.registry = new GroupRegistry(root, config);
    this.groups = new Map();
    this.queue = Promise.resolve();
    this.paused = false;
    this.nextGroup = 0;
    this.groupNames = new Map();
  }

  enqueue(operation) {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => this.onError('群成员关系同步'));
    return result;
  }

  path(chat) { return databasePath(this.root, this.config.chatId, chat); }

  async startGroup(chat) {
    if (this.paused || this.groups.has(chat) || this.registry.get(chat)?.status !== 'active') return;
    const since = this.registry.get(chat).since || 0;
    const config = {...this.config, chatId: chat, since, executionMode: this.config.executionMode || 'inherit'};
    const transport = this.transport.forGroup(chat, since);
    await this.startScope(chat, config, transport, this.path(chat));
    this.run(chat, '目录刷新', async service => {
      const bots = await transport.bots(chat);
      if (service.enabled) {
        service.collaborationBots = bots.filter(x=>typeof x.bot_id==='string'&&/^ou_[\w-]+$/.test(x.bot_id)&&x.bot_id!==this.config.botId)
          .map(x=>({id:x.bot_id,name:typeof x.bot_name==='string'?x.bot_name:x.bot_id}));
        service.conversations.seedBots(bots);
      }
      if(transport.participants)try{service.collaborationParticipants=await transport.participants(chat);}catch{}
      if (service.enabled) await service.announcements.refresh({force: true});
    });
  }

  async startPrivate(chat) {
    if (this.paused || this.groups.has(chat)) return;
    if (!validChat(chat) || this.registry.get(chat)) throw Error('私聊绑定与群配置冲突');
    const config = {...this.config, chatId: chat, chatType: 'p2p', since: this.config.privateSince};
    await this.startScope(chat, config, this.transport.forPrivate(chat, config.since),
      join(this.root, 'private', 'state.sqlite'));
  }

  async startScope(chat, config, transport, path) {
    const store = openGroupStore(path);
    let service;
    try {
      if (config.chatType === 'p2p') {
        const expected = JSON.stringify({app: config.appId, owner: config.owner, chat});
        const binding = store.one("SELECT value FROM meta WHERE key='private:binding'");
        if (binding ? binding.value !== expected : store.one('SELECT COUNT(*) n FROM tasks').n > 0) {
          throw Error('私聊存储绑定不一致，未复用历史');
        }
        store.run("INSERT OR IGNORE INTO meta VALUES('private:binding',?)", expected);
      }
      service = new Service(store, transport, config, this.runner);
      if(config.chatType!=='p2p'){
        const enabled=awarenessEnabled(this.root,chat,this.onError);
        if(enabled){
          if(store.one("SELECT value FROM meta WHERE key='awareness:disabled-at'")){
            store.run("DELETE FROM meta WHERE key IN ('awareness:disabled-at','awareness:enabled-at')");
          }
          service.awareness=new AwarenessService(store,transport,{...config,chatType:'group'}, {
            ...this.awarenessOptions,
            admitObservation:args=>admitObservation({store,config:{...config,chatType:'group'},transport,...args}),
            onNewTask:event=>{
              const result=service.conversations.receive(event,{awarenessAssignment:true});
              if(result?.queued)service.reactions.flush();
              return result;
            },
          });
        }else{
          store.run("INSERT INTO meta VALUES('awareness:disabled-at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",String(Date.now()));
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake'"))
            store.run("UPDATE awareness_intake SET state='expired',lease_until=0,error='group-disabled',updated=? WHERE state IN ('pending','processing')",Date.now());
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake_barriers'"))
            store.run("UPDATE awareness_intake_barriers SET state='released' WHERE state='pending'");
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_observation_pending'"))
            store.run("UPDATE awareness_observation_pending SET state='blocked',lease_until=0,claim_token=NULL,error='group-disabled',updated=? WHERE state IN ('pending','processing')",Date.now());
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observations'")){
            store.run("UPDATE jobs SET state='cancelled',error='该群已关闭群感知' WHERE kind='group-observation' AND state IN ('pending','running')");
            store.run("UPDATE group_observations SET state='cancelled',updated=? WHERE state='queued'",Date.now());
          }
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observation_reports'")){
            store.run(`UPDATE outbox SET state=CASE WHEN attempts>0 THEN 'uncertain' ELSE 'cancelled' END,
              error='该群已关闭群感知；已尝试投递的结果需核对' WHERE state='pending'
              AND id IN (SELECT outbox FROM group_observation_reports WHERE outbox IS NOT NULL)`);
            store.run("UPDATE group_observation_reports SET state='cancelled',updated=? WHERE state IN ('pending','queued')",Date.now());
          }
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_barrier_reports'")){
            store.run(`UPDATE outbox SET state=CASE WHEN attempts>0 THEN 'uncertain' ELSE 'cancelled' END,
              error='该群已关闭群感知；已尝试投递的结果需核对' WHERE state='pending'
              AND id IN (SELECT outbox FROM awareness_barrier_reports)`);
            store.run("UPDATE awareness_barrier_reports SET state='cancelled' WHERE state='queued'");
          }
        }
        const policy=readAlertPolicy(this.root,config,this.onError);
        if(policy)service.alertDuty=new AlertDuty(store,transport,config,policy);
      }
      // Live and replay deliveries share the same source-task correlation.
      service.receiveEvent = event => this.route(event,'platform-history');
      service.collaborationGroups = () => this.collaborationGroups(chat);
      service.conversations.validateCrossGroup = (target, peer) => this.validateCrossGroup(chat, target, peer);
      service.validateRegistered = (target,peers) => this.verifyRegistered(chat,target,peers);
      service.canDeliverCollaboration = target => this.registry.get(target)?.status==='active'&&this.groups.get(target)?.service.enabled===true;
      service.reassignmentSince = target => {
        const entry=this.registry.get(target);
        return entry?.status==='active'&&this.groups.get(target)?.service.enabled===true&&Number.isSafeInteger(entry.since)
          ?entry.since:null;
      };
      service.conversations.validateRegistered = (target,peers) => this.validateRegistered(chat,target,peers);
      service.persistConfig = updated => {
        const {project, runtime, model, executionMode} = updated;
        const next = {...this.config, project, runtime, model, executionMode};
        this.saveConfig(next);
        Object.assign(this.config, next);
        for (const group of this.groups.values()) {
          Object.assign(group.service.config, {project, runtime, model, executionMode});
        }
      };
      service.confirmations.interruptNative();
      store.recover();
      service.api = await startTaskApi(store, config);
    } catch (error) {
      store.close();
      throw error;
    }
    this.groups.set(chat, {service, store, pending: new Map()});
  }

  run(chat, name, callback) {
    const group = this.groups.get(chat);
    if (this.paused || !group?.service.enabled || group.pending.has(name)) return;
    const job = Promise.resolve().then(() => {
      if (group.service.enabled) return callback(group.service);
    }).catch(() => this.onError(name)).finally(() => group.pending.delete(name));
    group.pending.set(name, job);
  }

  async park(chat) {
    const group = this.groups.get(chat);
    if (!group) return;
    group.service.disable();
    this.groups.delete(chat);
    group.service.api.server.close();
    await Promise.allSettled(group.pending.values());
    await group.service.reactions.stop();
    group.store.close();
  }

  async purge(chat) {
    let record = this.registry.get(chat);
    if (!record) return;
    for (const [sourceChat, group] of this.groups) {
      if (sourceChat !== chat) cancelCrossGroup(group, chat);
    }
    // The event stops dispatch immediately. Wait for cancelled workers before
    // collecting their Codex IDs or deleting their database.
    await this.park(chat);
    const path = this.path(chat);
    let sessions = record.sessions;
    if (!sessions) {
      sessions = [];
      if (existsSync(path)) {
        const store = new Store(path, {readOnly: true});
        try {
          sessions = store.all("SELECT DISTINCT session FROM tasks WHERE runtime='codex' AND session IS NOT NULL")
            .map(row => row.session);
        } finally { store.close(); }
      }
      record = {status: 'purging', sessions};
      this.registry.set(chat, record);
    }
    // Delete only files reserved for this chat. Retain only retry metadata
    // until any Codex command has returned a verified deletion.
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(path + suffix, {force: true});
    if (sessions.length) await this.deleteThreads(this.config, sessions, remaining => {
      this.registry.set(chat, {status: 'purging', sessions: remaining});
    });
    this.registry.set(chat, null);
  }

  remove(chat) {
    if (!this.registry.get(chat)) return Promise.resolve();
    this.groups.get(chat)?.service.disable();
    if (this.registry.get(chat).status !== 'purging') this.registry.set(chat, {status: 'purging'});
    return this.purge(chat);
  }

  async add(chat, {name: label, external}) {
    let record = this.registry.get(chat);
    if (record?.status === 'purging' || record?.status === 'denied') return;
    // Only the complete joined-chat list supplies the trust decision. A change
    // to external membership invalidates an earlier automatic admission.
    if (record?.status === 'active' && record.autoInternal && external === true) {
      record = this.registry.discover(chat);
      await this.park(chat);
    }
    if (record?.status === 'active') {
      await this.startGroup(chat);
      return;
    }
    if (external === false) {
      this.registry.set(chat, {status: 'active', since: Date.now(), autoInternal: true});
      await this.startGroup(chat);
    } else if (!record || (record.status === 'pending' && !record.notified)) {
      const pending = record || this.registry.discover(chat);
      const name = typeof label === 'string' ? label.replace(/[<>&\r\n]/g, '').slice(0, 120) : '';
      const reason = external === true ? '飞书将该群标记为外部群' : '暂时无法确认该群是否为内部群';
      await this.ownerMessage(`${name || chat}（${chat}）等待启用。${reason}。\n回复 /enable-group ${pending.code} 启用，或 /deny-group ${pending.code} 拒绝。`);
      this.registry.set(chat, {...pending, notified: true});
    }
  }

  async ownerMessage(body) {
    await this.transport.send({id: randomUUID(), chat: this.config.owner, receive_id_type: 'open_id', body});
  }

  membership(kind, event) {
    if (!validChat(event.chat_id) || (event.app_id && event.app_id !== this.config.appId)) return;
    const chat = event.chat_id;
    // Stop immediately on a verified removal even if a reconciliation is
    // already awaiting an API response.
    if (kind === 'left') this.groups.get(chat)?.service.disable();
    return this.enqueue(async () => {
      if (kind === 'left') return this.remove(chat);
      const joined = await this.transport.joinedChats();
      if (joined.has(chat)) {
        this.groupNames.set(chat, joined.get(chat).name);
        await this.add(chat, joined.get(chat));
      }
    });
  }

  async reconcile() {
    // joinedChats fails on incomplete pagination. An error is not evidence of
    // removal and must not cause deletion of any history.
    const joined = await this.transport.joinedChats();
    this.groupNames = new Map([...joined].map(([chat, info]) => [chat, info.name]));
    for (const [chat, record] of this.registry.entries()) {
      if (record.status === 'purging' || !joined.has(chat)) {
        try { await this.remove(chat); } catch { this.onError('退群清理'); }
      }
    }
    for (const [chat, info] of joined) {
      try { await this.add(chat, info); } catch { this.onError('开通协作群'); }
    }
    await this.syncRegisteredTopics();
  }

  async syncRegisteredTopics(){
    for(const group of this.groups.values()){
      const requests=group.store.all(`SELECT d.remote_chat,d.target_root FROM conversation_deliveries d JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id WHERE d.delivery IN ('registered','cross-group') AND d.target_root IS NOT NULL AND x.state IN ('open','awaiting_final') AND x.deadline>?
        UNION SELECT json_extract(j.input,'$.consultationResult.chat'),json_extract(j.input,'$.consultationResult.message')
        FROM jobs j JOIN conversation_deliveries d ON d.exchange_id=json_extract(j.input,'$.consultationResult.exchange')
        JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
        WHERE d.delivery IN ('registered','cross-group') AND j.task IN (SELECT task FROM conversations WHERE app=d.app AND chat=d.chat AND root=d.root)
          AND json_extract(j.input,'$.consultationResult.chat')=d.remote_chat AND x.state IN ('open','awaiting_final') AND x.deadline>?`,Date.now(),Date.now());
      for(const row of requests){
        const target=this.groups.get(row.remote_chat);
        if(!target?.service.enabled)continue;
        target.store.run('INSERT OR IGNORE INTO meta VALUES(?,?)','registered:topic:'+row.target_root,'1');
        if(target.store.one('SELECT root FROM sync_threads WHERE app=? AND chat=? AND root=?',this.config.appId,row.remote_chat,row.target_root))continue;
        // A revoked message cannot acquire a thread while it remains deleted.
        // Keep the source exchange unchanged and periodically recheck instead
        // of logging the same known condition at every reconciliation.
        const deletedKey='registered:deleted:'+row.target_root;
        const checked=Number(target.store.one('SELECT value FROM meta WHERE key=?',deletedKey)?.value)||0;
        if(checked>Date.now()-30*60*1000)continue;
        try{
          const raw=await target.service.transport.getMessage(row.target_root);
          target.store.run('DELETE FROM meta WHERE key=?',deletedKey);
          if(raw.chat_id!==row.remote_chat||raw.deleted||!raw.thread_id)continue;
          target.store.run('INSERT OR IGNORE INTO sync_threads VALUES(?,?,?,?,?)',this.config.appId,row.remote_chat,row.target_root,raw.thread_id,Number(raw.create_time)||Date.now());
        }catch(error){
          if(error?.code==='MESSAGE_DELETED')target.store.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',deletedKey,String(Date.now()));
          else this.onError('已登记协作话题补收');
        }
      }
    }
  }

  route(event,source=null) {
    if (this.paused || event.app !== this.config.appId || !event.sender) return;
    if (event.chatType !== 'p2p') {
      const target=this.groups.get(event.chat);
      if(!target)return;
      if(this.registry.get(event.chat)?.status!=='active'||!target.service.enabled)return {ignored:true};
      const duty=target.service.alertDuty;
      if(duty?.matches(event))return duty.receive(event);
      const matches=[];
      for(const [sourceChat,group] of this.groups){
        for(const link of crossCandidates(group,event))if(sourceChat!==event.chat||link.delivery==='registered')matches.push({group,link});
      }
      if(matches.length>1)return {ignored:'ambiguous-cross-consultation'};
      if(matches.length===1){
        const {group,link}=matches[0];
        return publicConclusion(target.service.transport,event).then(conclusion=>acceptCrossResult(group,link,event,conclusion));
      }
      const result=target.service.receive(event);
      if(result?.ignored==='unrelated'&&target.service.awareness&&['platform-event','platform-history'].includes(source)){
        const accepted=target.service.awareness.receive(event,source);
        if(accepted?.reason==='overflow')return {...result,awarenessOverflow:true};
      }
      return result;
    }
    const command = event.text.trim();
    const requested = command.match(/^\/(enable-group|deny-group) ([a-f0-9]{16})$/);
    if (requested || ['开启自主执行', '恢复默认执行权限'].includes(command)) {
      if (event.senderType !== 'user' || event.sender !== this.config.owner) return;
      return this.enqueue(async () => {
        if (!requested) {
          const executionMode = command === '开启自主执行' ? 'reviewed-autonomy' : 'inherit';
          const next = {...this.config, executionMode};
          this.saveConfig(next);
          Object.assign(this.config, next);
          for (const group of this.groups.values()) group.service.config.executionMode = executionMode;
          await this.ownerMessage('Baymax 已保存执行权限设置，后续任务生效。');
          return;
        }
        const [, action, code] = requested;
        const match = this.registry.entries().find(([, entry]) => entry.status === 'pending' && entry.code === code);
        if (!match) return;
        const [chat] = match;
        const joined = await this.transport.joinedChats();
        if (!joined.has(chat)) return this.remove(chat);
        this.registry.set(chat, action === 'enable-group'
          ? {status: 'active', since: Date.now()} : {status: 'denied'});
        await this.startGroup(chat);
        await this.ownerMessage(action === 'enable-group' ? 'Baymax 已启用该群。' : 'Baymax 已记录拒绝。');
      });
    }

    // A completed group exchange no longer matches directReply. Deduplicate its
    // original private platform message before considering the ordinary inbox.
    for (const {store} of this.groups.values()) {
      if (store.one('SELECT id FROM conversation_messages WHERE app=? AND id=? UNION ALL SELECT id FROM messages WHERE app=? AND id=? LIMIT 1',
        event.app, event.id, event.app, event.id)) return {duplicate: true};
    }
    const approval = command.match(/^\/(?:confirm|reject) (A-[a-f0-9-]{12})$/);
    const matches = [...this.groups.values()].filter(({service, store}) => service.enabled && (
      approval ? store.one('SELECT id FROM owner_confirmations WHERE id=?', approval[1])
        : service.conversations.directReply(event)
    ));
    if (matches.length === 1) return matches[0].service.receive(event);
    // Never reinterpret an ambiguous exchange or an expired approval as a task.
    if (matches.length || /^\/(?:confirm|reject|enable-group|deny-group)\b/.test(command)) return;
    if (event.senderType !== 'user' || event.sender !== this.config.owner || !validChat(event.chat)) return;
    return this.enqueue(async () => {
      if (this.config.privateChatId && this.config.privateChatId !== event.chat) return;
      if (!this.config.privateChatId) {
        if (this.registry.get(event.chat)) return;
        const next = {...this.config, privateChatId: event.chat,
          privateSince: Math.min(Date.now(), event.created || Date.now())};
        this.saveConfig(next);
        Object.assign(this.config, next);
      }
      await this.startPrivate(event.chat);
      return this.groups.get(event.chat)?.service.receive(event);
    });
  }

  collaborationGroups(sourceChat) {
    return [...this.groups].filter(([chat,group])=>chat!==sourceChat&&this.registry.get(chat)?.status==='active'&&group.service.enabled)
      .map(([chat,group])=>({chat,name:this.groupNames.get(chat)||chat,bots:(group.service.collaborationBots||[]).map(x=>({...x}))}));
  }

  validateRegistered(sourceChat,targetChat,peers){
    if(!this.groups.get(sourceChat)?.service.enabled||!validChat(targetChat)||this.registry.get(targetChat)?.status!=='active')throw Error('协作来源或目标群未启用');
    const target=this.groups.get(targetChat),members=target?.service.collaborationParticipants||[];
    if(!target?.service.enabled||!Array.isArray(peers)||!peers.length||peers.length>8||new Set(peers).size!==peers.length
      ||!peers.every(id=>id!==this.config.botId&&members.some(member=>member.id===id)))throw Error('协作参与者缺少目标群的平台身份核验');
    return true;
  }

  async verifyRegistered(sourceChat,targetChat,peers){
    const target=this.groups.get(targetChat);
    if(this.registry.get(targetChat)?.status!=='active'||!target?.service.enabled||!target.service.transport.participants)throw Error('目标群无法核验参与者');
    const members=await target.service.transport.participants(targetChat);
    if(!target.service.enabled)throw Error('目标群已停止');
    target.service.collaborationParticipants=members;
    return this.validateRegistered(sourceChat,targetChat,peers);
  }

  // Explicit local reconciliation of an already sent, owner-authorized request.
  // Verification never sends the request again or selects a task by recency.
  async registerExistingCollaboration({sourceChat,sourceTask,sourceRoot,targetChat,targetRoot,peers,remoteRequest,resultIds=[]}){
    await this.verifyRegistered(sourceChat,targetChat,peers);
    const source=this.groups.get(sourceChat),target=this.groups.get(targetChat);
    const request=await target.service.transport.getMessage(remoteRequest);
    const mentions=(request.mentions||[]).map(item=>typeof item.id==='string'?item.id:item.id?.open_id);
    if(request.chat_id!==targetChat||request.message_id!==remoteRequest||request.deleted
      ||(request.sender?.open_bot_id||request.sender?.id)!==this.config.botId
      ||![request.root_id,request.message_id].includes(targetRoot)||!peers.every(peer=>mentions.includes(peer)))throw Error('已有协作缺少真实请求、话题或参与者证据');
    const verified=[];
    for(const id of resultIds){
      const raw=await target.service.transport.getMessage(id),event=target.service.transport.fromHistory(raw);
      if(!event||event.chat!==targetChat||!peers.includes(event.sender)||![event.root,event.parent,event.id].includes(targetRoot))throw Error('已有结论不属于该协作话题');
      const conclusion=await publicConclusion(target.service.transport,event);
      verified.push({event,conclusion});
    }
    const receipt=source.store.tx(()=>{
      const link=backfillRegistered(source,{sourceTask,sourceRoot,targetChat,targetRoot,peers,remoteRequest});
      const results=verified.map(({event,conclusion})=>acceptCrossResult(source,{...link,task:sourceTask},event,conclusion));
      return {linked:true,exchange:link.exchange_id,results};
    });
    target.store.run('INSERT OR IGNORE INTO meta VALUES(?,?)','registered:topic:'+targetRoot,'1');
    if(request.thread_id)target.store.run('INSERT OR IGNORE INTO sync_threads VALUES(?,?,?,?,?)',this.config.appId,targetChat,targetRoot,request.thread_id,Number(request.create_time)||Date.now());
    return receipt;
  }

  validateCrossGroup(sourceChat,targetChat,peer) {
    if(sourceChat===targetChat||!validChat(targetChat)||this.registry.get(targetChat)?.status!=='active')throw Error('目标群尚未启用');
    const target=this.groups.get(targetChat);
    if(!target?.service.enabled||!target.service.collaborationBots?.some(x=>x.id===peer)
      ||peer===this.config.botId)throw Error('目标机器人缺少该群的平台身份核验');
    return true;
  }

  async backfillConsultation(options) {
    const {sourceChat,sourceTask,sourceRoot,targetChat,targetRoot,peer,remoteRequest,resultId}=options;
    const source=this.groups.get(sourceChat),target=this.groups.get(targetChat);
    if(!source?.service.enabled||!target?.service.enabled)throw Error('旧咨询的来源或目标未启用');
    this.validateCrossGroup(sourceChat,targetChat,peer);
    const request=await target.service.transport.getMessage(remoteRequest);
    if(request.chat_id!==targetChat||request.message_id!==remoteRequest||request.deleted
      ||(request.sender?.open_bot_id||request.sender?.id)!==this.config.botId
      ||![request.root_id,request.message_id].includes(targetRoot))throw Error('旧咨询请求缺少准确的平台来源');
    const link=backfillCrossLink(source,{sourceTask,sourceRoot,targetChat,targetRoot,peer,remoteRequest});
    if(!resultId)return {linked:true,exchange:link.exchange_id};
    if(!/^om_[\w-]+$/.test(resultId))throw Error('旧结论消息 ID 无效');
    const raw=await target.service.transport.getMessage(resultId),event=target.service.transport.fromHistory(raw);
    if(!event||event.app!==this.config.appId||event.chat!==targetChat||event.sender!==peer
      ||![event.root,event.parent,event.id].includes(targetRoot))throw Error('旧结论不属于明确指定的咨询');
    const conclusion=await publicConclusion(target.service.transport,event);
    return acceptCrossResult(source,{...link,task:sourceTask},event,conclusion);
  }

  dispatch() {
    if (this.paused) return;
    const groups = [...this.groups];
    const budget = this.config.maxConcurrency || 3;
    let inFlight = groups.reduce((n,[,group])=>n+Number(group.pending.has('任务'))+Number(group.pending.has('群感知')),0);
    for (const [chat] of groups) this.run(chat, '出站消息', service => service.flush());
    for (const [chat] of groups) this.run(chat, '群观察通知', service => service.flushGroupObservationReports());
    // An alert never enters the owner's executor or receives a task API token.
    for(const [chat,{service}] of groups)if(service.alertDuty?.pending())
      this.run(chat,'告警值班',async current=>{
        await current.alertDuty.process();
        await current.flush();
      });

    // Start after the last admitted group so busy groups take turns. Empty or
    // blocked queues do not reserve a worker slot.
    const start = this.nextGroup % (groups.length || 1);
    for (let offset = 0; offset < groups.length && inFlight < budget; offset++) {
      const index = (start + offset) % groups.length;
      const [chat, group] = groups[index];
      if (!group.service.enabled || group.pending.has('任务') || !group.store.nextJob()) continue;
      this.run(chat, '任务', service => service.tick());
      this.nextGroup = (index + 1) % groups.length;
      inFlight++;
    }
    // Existing assignments have priority. Classifiers share the same global
    // budget, and each group's queue retains pending work across restarts.
    for(let offset=0;offset<groups.length&&inFlight<budget;offset++){
      const [chat,group]=groups[(start+offset)%groups.length];
      if(!group.service.enabled||group.pending.has('群感知')||!group.service.awareness?.pending()
        ||group.store.one("SELECT value FROM meta WHERE key='maintenance:draining'"))continue;
      this.run(chat,'群感知',async service=>{await service.awareness.process();await service.flush();});
      inFlight++;
    }
  }

  async start() {
    if (this.config.privateChatId) await this.startPrivate(this.config.privateChatId);
    await this.enqueue(() => this.reconcile());
    if (this.paused) return;
    // Reuse one Feishu connection for all joined groups.
    const listener = this.transport.listen(e => this.route(e,'platform-event'), (kind, data) => this.membership(kind, data));
    Promise.resolve(listener).catch(() => this.onError('飞书长连接'));
    this.jobs = setInterval(() => this.dispatch(), 2000);
    this.history = setInterval(() => {
      for (const [chat] of this.groups) this.run(chat, '历史补收', service => service.reconcile());
    }, 30000);
    this.memberships = setInterval(() => this.enqueue(() => this.reconcile()).catch(() => {}), 60000);
  }

  async stop() {
    this.paused = true;
    clearInterval(this.jobs);
    clearInterval(this.history);
    clearInterval(this.memberships);
    this.transport.ws?.close();
    for (const group of this.groups.values()) group.service.disable();
    await this.queue;
    await Promise.allSettled([...this.groups.keys()].map(chat => this.park(chat)));
  }
}
