import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import {normalizeSubject,subjectOf} from './task-subject.mjs';

// A callback can carry a human sender ID, but it is never a new assignment.
export function ownerInstruction(input,owner){
  const e=input.event;
  return !!owner&&e?.sender===owner&&['user','local'].includes(e.senderType)
    &&!input.notice&&!input.consultationResult&&!input.terminal&&!input.referenceOnly&&!input.observation
    &&!e.privateReply&&!e.sourceChat;
}

function holds(value){
  try{
    const data=JSON.parse(value),items=Array.isArray(data?.items)?data.items:[data];
    if(!items.length||!items.every(x=>x&&typeof x.job==='string'&&/^om_[\w-]+$/.test(x.message||'')
      &&/^om_[\w-]+$/.test(x.root||'')&&Number.isSafeInteger(x.createdAt)
      &&/^cli_[\w-]+$/.test(x.app||'')&&/^oc_[\w-]+$/.test(x.chat||'')&&/^ou_[\w-]+$/.test(x.owner||'')
      &&['decision','sensitive','blocked'].includes(x.reason)))return null;
    return items;
  }catch{return null;}
}

// Multiple distinct decisions on one task remain independent. Adding a
// second observation must never erase an earlier unresolved decision.
export function addObservationHold(store,task,item){
  if(!store.db.isTransaction)return store.tx(()=>addObservationHold(store,task,item));
  const key='observation:hold:'+task,row=store.one('SELECT value FROM meta WHERE key=?',key);
  const items=row?holds(row.value):[];
  if(!items)throw Error('群观察暂停记录不可核验');
  if(!items.some(x=>x.job===item.job))items.push(item);
  const value=JSON.stringify({version:1,items});
  if(!holds(value))throw Error('群观察暂停记录无效');
  store.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,value);
}

export function hasObservationHold(store,task,job){
  const row=store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+task);
  return !!row&&!!holds(row.value)?.some(item=>item.job===job);
}

function decisionText(text,reason){
  if(typeof text!=='string'||!text.trim())return false;
  const value=text.trim();
  if(/^(?:不同意|不批准|不允许|拒绝|取消)(?:$|[\s，。！!：:]|合并|合码|发布|部署|执行|修改)/.test(value))return true;
  // The held record does not contain an independently verified next action.
  // A positive reply or "重试" cannot safely resume that unknown old phase;
  // the latter must revalidate the source before any continuation.
  return false;
}

function verifiedOwnerTopic(store,task,input,{requireSubject=false}={}){
  const event=input.event;
  if(!event||store.boundOwner!==task.owner||event.senderType!=='user'||event.sender!==task.owner||event.chatType!=='group'
    ||!/^om_[\w-]+$/.test(event.id||'')||!Number.isSafeInteger(event.created)
    ||!/^cli_[\w-]+$/.test(event.app||'')||!/^oc_[\w-]+$/.test(event.chat||'')
    ||event.privateReply||event.sourceChat||event.sourceChatType
    ||![undefined,'platform-event','platform-history'].includes(event.source))return false;
  const route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=? AND task=?',event.app,event.chat,input.replyRoot,task.id);
  if(!route)return false;
  const refs=[event.root,event.parent].filter(x=>typeof x==='string'&&/^om_[\w-]+$/.test(x));
  if(!refs.some(id=>id===input.replyRoot||store.one('SELECT id FROM conversation_messages WHERE app=? AND chat=? AND id=? AND root=?',event.app,event.chat,id,input.replyRoot)))return false;
  const expectedRow=store.one('SELECT value FROM meta WHERE key=?','task-subject:'+task.id);
  let expected;try{expected=normalizeSubject(JSON.parse(expectedRow?.value||'null')?.subject);}catch{return false;}
  if(requireSubject&&!expected)return false;
  const subject=subjectOf(event.text,{knownSubjects:expected?[expected]:[]});
  if(subject.status==='ambiguous'||subject.status==='resolved'&&subject.subject!==expected&&subject.subject!=='task:'+task.id)return false;
  return true;
}

function selectedHold(store,task,input,items){
  if(!verifiedOwnerTopic(store,task,input,{requireSubject:true}))return null;
  const event=input.event;
  const matches=items.filter(item=>item.app===event.app&&item.chat===event.chat&&item.owner===task.owner
    &&item.root===input.replyRoot&&event.created>item.createdAt&&decisionText(event.text,item.reason));
  if(matches.length===1&&items.length===1)return matches[0];
  if(!event.parent)return null;
  const reportTable=store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observation_reports'");
  const directed=matches.filter(item=>item.message===event.parent||(reportTable&&store.one(`SELECT o.id FROM group_observation_reports r
    JOIN outbox o ON o.id=r.outbox WHERE r.app=? AND r.chat=? AND r.job=? AND o.state='sent' AND o.remote=?`,
    event.app,event.chat,item.job,event.parent)));
  return directed.length===1?directed[0]:null;
}

function explicitOwnerWork(text){
  return typeof text==='string'&&/^(?:请|麻烦|帮我|现在|直接)\s*(?:核对|检查|查看|调查|调研|分析|总结|回答|搜索|编写|修改|修复|实现|测试|创建)\s*\S/.test(text.trim());
}

function selectedBlockedBarrier(store,task,input){
  if(!verifiedOwnerTopic(store,task,input))return null;
  const event=input.event,text=(event.text||'').trim();
  // Explicitly disregard one known feedback item, not a general approval.
  if(!/^(?:请\s*)?(?:忽略|跳过|不处理)\s*(?:(?:这条|这一条|这次|此|该|这份)?(?:反馈|回复|消息|结果)|om_[\w-]+)\s*(?:并|后)?\s*(?:继续|接着处理|处理剩余)(?:$|[\s，。！!：:])/.test(text))return null;
  const rows=store.all(`SELECT * FROM awareness_intake_barriers WHERE app=? AND chat=? AND task=? AND root=? AND state='blocked' AND created<?`,
    event.app,event.chat,task.id,input.replyRoot,event.created);
  if(rows.length===1)return rows[0];
  const hasReports=!!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_barrier_reports'");
  const direct=rows.filter(row=>event.parent===row.message||text.includes(row.message)||(hasReports&&store.one(`SELECT o.id FROM awareness_barrier_reports r
    JOIN outbox o ON o.id=r.outbox WHERE r.app=? AND r.chat=? AND r.task=? AND r.root=? AND r.message=?
      AND o.state='sent' AND o.remote=?`,event.app,event.chat,task.id,input.replyRoot,row.message,event.parent)));
  return direct.length===1?direct[0]:null;
}

export class Store {
  constructor(path,{readOnly=false}={}) {
    if(readOnly){
      this.db=new DatabaseSync(path,{readOnly:true});
      this.db.exec('PRAGMA busy_timeout=5000');
      return;
    }
    if(path !== ':memory:') mkdirSync(dirname(path), {recursive:true, mode:0o700});
    this.db = new DatabaseSync(path);
    if(path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,title TEXT NOT NULL,project TEXT NOT NULL,
        runtime TEXT NOT NULL,session TEXT,owner TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'ready');
      CREATE UNIQUE INDEX IF NOT EXISTS session_owner ON tasks(runtime,session) WHERE session IS NOT NULL;
      CREATE TABLE IF NOT EXISTS consults(id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),
        app TEXT NOT NULL,chat TEXT NOT NULL,root TEXT UNIQUE,approver TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,proposal TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'waiting');
      CREATE TABLE IF NOT EXISTS messages(app TEXT NOT NULL,id TEXT NOT NULL,chat TEXT NOT NULL,
        consult TEXT, sender TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL,
        PRIMARY KEY(app,id));
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),
        consult TEXT,kind TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',error TEXT);
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,chat TEXT NOT NULL,root TEXT,consult TEXT,
        body TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',remote TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS roles(member TEXT PRIMARY KEY,body TEXT NOT NULL,source TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS task_threads(app TEXT NOT NULL,chat TEXT NOT NULL,root TEXT NOT NULL,task TEXT NOT NULL REFERENCES tasks(id),PRIMARY KEY(app,chat,root));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS job_reactions(job TEXT PRIMARY KEY REFERENCES jobs(id),message TEXT NOT NULL UNIQUE,
      received TEXT,processing TEXT,phase TEXT NOT NULL DEFAULT '',settled INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,error TEXT);`);
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='receive_id_type'))this.db.exec("ALTER TABLE outbox ADD COLUMN receive_id_type TEXT NOT NULL DEFAULT 'chat_id'");
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='reaction_job'))this.db.exec('ALTER TABLE outbox ADD COLUMN reaction_job TEXT');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='reaction_deadline'))this.db.exec('ALTER TABLE outbox ADD COLUMN reaction_deadline INTEGER');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='presentation'))this.db.exec('ALTER TABLE outbox ADD COLUMN presentation TEXT');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='reply_to'))this.db.exec('ALTER TABLE outbox ADD COLUMN reply_to TEXT');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='reply_peer'))this.db.exec('ALTER TABLE outbox ADD COLUMN reply_peer TEXT');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='reply_quote'))this.db.exec('ALTER TABLE outbox ADD COLUMN reply_quote TEXT');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='owner_report'))this.db.exec('ALTER TABLE outbox ADD COLUMN owner_report INTEGER NOT NULL DEFAULT 0');
    if(!this.all('PRAGMA table_info(outbox)').some(x=>x.name==='alert_source'))this.db.exec('ALTER TABLE outbox ADD COLUMN alert_source TEXT');
    if(!this.all('PRAGMA table_info(job_reactions)').some(x=>x.name==='fallback'))this.db.exec('ALTER TABLE job_reactions ADD COLUMN fallback TEXT');
    // Earlier releases kept OnIt after completion. Reopen only recorded rows
    // that still hold a state reaction; newly cleaned rows have both IDs null.
    this.run("UPDATE job_reactions SET settled=0,phase='',attempts=0,retry_at=0 WHERE settled=1 AND (received IS NOT NULL OR processing IS NOT NULL)");
  }
  one(sql,...args) {return this.db.prepare(sql).get(...args);}
  all(sql,...args) {return this.db.prepare(sql).all(...args);}
  run(sql,...args) {return this.db.prepare(sql).run(...args);}
  tx(fn) {this.db.exec('BEGIN IMMEDIATE'); try {const x=fn(); this.db.exec('COMMIT'); return x;} catch(e){this.db.exec('ROLLBACK');throw e;}}
  task(id) {const t=this.one('SELECT * FROM tasks WHERE id=?',id);if(!t)throw Error('未知任务');return t;}
  consult(id) {const c=this.one('SELECT * FROM consults WHERE id=?',id);if(!c)throw Error('未知咨询');return c;}
  createTask({title,project,runtime,owner}) {
    if(!['codex','claude'].includes(runtime))throw Error('不支持的 Agent');
    if(!title || !project || !owner)throw Error('缺少任务字段');
    const id='T-'+randomUUID().slice(0,8);
    this.run('INSERT INTO tasks(id,title,project,runtime,owner) VALUES(?,?,?,?,?)',id,title,project,runtime,owner);return this.task(id);
  }
  pendingOwnerInput(task,owner,after){
    return this.all(`SELECT id,input FROM jobs WHERE task=? AND state='pending' AND kind='conversation'
      AND rowid>? AND json_extract(input,'$.continuationOf') IS NULL
      AND json_extract(input,'$.event.sender')=? ORDER BY rowid`,task,after,owner)
      .find(row=>ownerInstruction(JSON.parse(row.input),owner));
  }
  queue(task,kind,input,consult=null) {
    const e=input.event;
    // A fresh instruction from this task's owner supersedes queued internal
    // phases. It never interrupts an executor or removes another user request.
    if(kind==='conversation'&&input.continuationOf==null&&ownerInstruction(input,this.task(task).owner)){
      const key='observation:hold:'+task,held=this.one('SELECT value FROM meta WHERE key=?',key);
      const hasBarriers=!!this.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake_barriers'");
      let pendingBarrier=hasBarriers&&!!this.one("SELECT 1 FROM awareness_intake_barriers WHERE task=? AND state IN ('pending','blocked') LIMIT 1",task);
      if((held||pendingBarrier)&&!this.db.isTransaction)return this.tx(()=>this.queue(task,kind,input,consult));
      let blocked=!!held;
      if(held){
        const items=holds(held.value),selected=items&&selectedHold(this,this.task(task),input,items);
        if(selected){
          const remaining=items.filter(item=>item.job!==selected.job);
          if(remaining.length)this.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({version:1,items:remaining}),key);
          else{this.run('DELETE FROM meta WHERE key=?',key);blocked=false;}
        }
      }
      if(pendingBarrier){
        const selected=selectedBlockedBarrier(this,this.task(task),input);
        if(selected){
          this.run("UPDATE awareness_intake_barriers SET state='released' WHERE app=? AND chat=? AND message=? AND task=? AND state='blocked'",
            selected.app,selected.chat,selected.message,task);
          pendingBarrier=!!this.one("SELECT 1 FROM awareness_intake_barriers WHERE task=? AND state IN ('pending','blocked') LIMIT 1",task);
        }
        if(pendingBarrier&&!explicitOwnerWork(e?.text))blocked=true;
      }
      if(blocked){
        // Until the owner explicitly resolves the held decision, comments in
        // the topic remain read-only and cannot cancel the saved owner phase.
        input={...input,observation:true,referenceOnly:true};
      }else this.run(`UPDATE jobs SET state='cancelled',error='已由本人新指令替代，未重放旧续阶段'
        WHERE task=? AND state='pending' AND kind='conversation'
          AND json_extract(CASE WHEN json_valid(input) THEN input ELSE '{}' END,'$.continuationOf') IS NOT NULL`,task);
    }
    const id=randomUUID();this.run('INSERT INTO jobs(id,task,consult,kind,input) VALUES(?,?,?,?,?)',id,task,consult,kind,JSON.stringify(input));
    if(kind==='conversation'&&e?.senderType==='user'&&/^om_[\w-]+$/.test(e.id||'')&&e.source!=='owner-confirmation'){
      this.run('INSERT OR IGNORE INTO job_reactions(job,message) VALUES(?,?)',id,e.id);
    }
    return id;
  }
  send(chat,root,body,consult=null,presentation=null) {
    const id=randomUUID();this.run('INSERT INTO outbox(id,chat,root,body,consult,presentation) VALUES(?,?,?,?,?,?)',id,chat,root,body,consult,presentation?JSON.stringify(presentation):null);return id;
  }
  sendDirect(peer,body) {
    const id=this.send(peer,null,body);
    this.run("UPDATE outbox SET receive_id_type='open_id' WHERE id=?",id);return id;
  }
  addressReply(out,message,peer,quote=null) {
    if(!/^om_[\w-]+$/.test(message||'')||!/^ou_[\w-]+$/.test(peer||''))throw Error('回复缺少可信平台消息或发送者');
    if(quote!==null&&(typeof quote!=='string'||[...quote].length>240))throw Error('原消息摘录无效');
    this.run("UPDATE outbox SET reply_to=?,reply_peer=?,reply_quote=? WHERE id=? AND state='pending' AND receive_id_type='chat_id'",message,peer,quote,out);
  }
  open({task,app,chat,approver,proposal}) {
    return this.tx(()=>{
      const t=this.task(task);if(['cancelled','paused'].includes(t.state))throw Error('任务已停止');
      if(!approver?.startsWith('ou_') || !proposal?.trim())throw Error('需要明确负责人和方案');
      const id='C-'+randomUUID().slice(0,8);
      this.run('INSERT INTO consults(id,task,app,chat,approver,proposal) VALUES(?,?,?,?,?,?)',id,task,app,chat,approver,proposal);
      this.run("UPDATE tasks SET state='waiting' WHERE id=?",task);
      this.send(chat,null,`${t.title}｜${task}｜${id} v1\n<at user_id="${approver}">负责人</at>\n${proposal}\n确认执行请回复：/approve ${id} 1；也可以继续提问。`,id);
      return this.consult(id);
    });
  }
  revise(id,proposal) {
    return this.tx(()=>{
      const c=this.consult(id);if(!['waiting','discussing'].includes(c.state))throw Error('当前状态不允许修订');
      if(!proposal?.trim())throw Error('方案不能为空');
      this.run("UPDATE consults SET proposal=?,version=version+1,state='waiting' WHERE id=?",proposal,id);
      this.send(c.chat,c.root,`${id} v${c.version+1}\n${proposal}\n确认：/approve ${id} ${c.version+1}`);
      return this.consult(id);
    });
  }
  resolve(e) {
    const roots=[e.root,e.parent,e.thread].filter(Boolean);
    for(const root of roots) {
      const c=this.one('SELECT * FROM consults WHERE app=? AND chat=? AND root=?',e.app,e.chat,root);
      if(c)return c;
      const m=this.one('SELECT consult FROM messages WHERE app=? AND chat=? AND id=?',e.app,e.chat,root);
      if(m?.consult)return this.consult(m.consult);
    }
    return null;
  }
  resolveTask(e) {
    for(const root of [e.root,e.parent,e.thread].filter(Boolean)){
      const t=this.one('SELECT task FROM task_threads WHERE app=? AND chat=? AND root=?',e.app,e.chat,root);
      if(t)return this.task(t.task);
    }
    return null;
  }
  approve(id,version,sender) {
    const c=this.consult(id), t=this.task(c.task);
    if(c.approver!==sender)throw Error('只有指定负责人可以确认此咨询');
    if(c.version!==version)throw Error('方案版本已变化，请确认最新版本');
    if(!['waiting','discussing'].includes(c.state))throw Error('该咨询已确认或关闭');
    if(['cancelled','paused','uncertain'].includes(t.state))throw Error('任务已停止或需要核对');
    if(this.one("SELECT id FROM jobs WHERE task=? AND state='running'",t.id))throw Error('Agent 正在处理本轮讨论，请等回复后确认最新方案');
    this.run("UPDATE consults SET state='approved' WHERE id=?",id);
    this.run("UPDATE jobs SET state='cancelled' WHERE consult=? AND kind='discuss' AND state='pending'",id);
    const pending=this.one("SELECT id FROM consults WHERE task=? AND state IN ('waiting','discussing')",t.id);
    if(!pending){this.run("UPDATE tasks SET state='ready' WHERE id=?",t.id);this.queue(t.id,'execute',{approvedConsult:id,version,proposal:c.proposal},id);}
  }
  ingest(e,owner) {
    if(e.senderType!=='user')return {ignored:'bot'};
    return this.tx(()=>{
      if(this.one('SELECT id FROM messages WHERE app=? AND id=?',e.app,e.id))return {duplicate:true};
      const c=this.resolve(e);
      const shortcuts={'查看任务':'/tasks','我的任务':'/tasks','帮助':'/help'};
      e={...e,text:shortcuts[e.text]||e.text};
      const linked=c?this.task(c.task):this.resolveTask(e);
      if(linked && ['暂停这个任务','取消这个任务'].includes(e.text))e.text=`/${e.text.startsWith('暂停')?'pause':'cancel'} ${linked.id}`;
      if(linked && e.text==='已核对，继续这个任务')e.text=`/resume ${linked.id}`;
      this.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)',e.app,e.id,e.chat,c?.id??null,e.sender,e.text,Date.now());
      try {
        if(e.text==='/help'){
          this.send(e.chat,e.root??e.id,'回复咨询话题即可讨论。安装者可说“查看任务”“暂停这个任务”“取消这个任务”。确认执行请引用最新方案并使用附带的 /approve 指令。职责介绍：/role 负责内容。');return {help:true};
        }
        if(e.text.startsWith('/role ') || (!c && /^我(主要)?负责/.test(e.text))){
          this.run('INSERT INTO roles VALUES(?,?,?) ON CONFLICT(member) DO UPDATE SET body=excluded.body,source=excluded.source',e.sender,e.text.replace(/^\/role /,''),e.id);
          this.send(e.chat,e.root??e.id,'已更新你的职责介绍。');return {role:true};
        }
        if(e.text==='/tasks') {
          if(e.sender!==owner)throw Error('只有安装者可以查看全部任务');
          this.send(e.chat,e.root??e.id,this.all('SELECT id,title,state FROM tasks').map(t=>`${t.id} ${t.title} · ${t.state}`).join('\n')||'暂无任务');return {tasks:true};
        }
        const cancel=e.text.match(/^\/(cancel|pause) (T-[\w-]+)$/);
        if(cancel){
          const t=this.task(cancel[2]);if(e.sender!==t.owner)throw Error('只有任务所有者可以停止任务');
          const state=cancel[1]==='cancel'?'cancelled':'paused';
          this.run('UPDATE tasks SET state=? WHERE id=?',state,t.id);
          this.run("UPDATE jobs SET state='cancelled' WHERE task=? AND state='pending'",t.id);
          if(state==='cancelled')this.run("UPDATE consults SET state='cancelled' WHERE task=? AND state IN ('waiting','discussing','approved')",t.id);
          this.send(e.chat,e.root??e.id,'已停止排队工作；正在运行的进程将收到中断。');return {stop:t.id};
        }
        const resume=e.text.match(/^\/resume (T-[\w-]+)$/);
        if(resume){
          const t=this.task(resume[1]);if(e.sender!==t.owner)throw Error('只有任务所有者可以恢复任务');
          if(!['paused','failed','uncertain'].includes(t.state))throw Error('只有暂停、失败或已核对的中断任务可恢复；取消任务不可复活');
          if(this.one("SELECT id FROM jobs WHERE task=? AND state='running'",t.id))throw Error('原进程尚未结束，请稍后核对');
          const pending=this.one("SELECT id FROM consults WHERE task=? AND state IN ('waiting','discussing')",t.id);
          this.run('UPDATE tasks SET state=? WHERE id=?',pending?'waiting':'ready',t.id);
          if(!pending)this.queue(t.id,'execute',{request:'所有者已核对中断前发生的操作，要求继续原任务。先检查工作区与原会话现状，不重复已完成操作。',replyRoot:e.root??e.parent??e.id});
          this.send(e.chat,e.root??e.id,pending?'已恢复等待，请在原咨询话题继续讨论。':'已恢复原任务队列，执行前将核对工作区。');return {resumed:t.id};
        }
        const approval=e.text.match(/^\/approve (C-[\w-]+) (\d+)$/);
        if(approval){
          if(!c || c.id!==approval[1])throw Error('请在对应咨询话题内确认，不能跨话题批准');
          this.approve(c.id,Number(approval[2]),e.sender);this.send(e.chat,c.root,'确认已记录；依赖全部满足后恢复原任务。');return {approved:true};
        }
        if(!c){
          if(linked && e.sender===linked.owner){
            if(['ready','done'].includes(linked.state)){
              this.run("UPDATE tasks SET state='ready' WHERE id=?",linked.id);
              this.queue(linked.id,'execute',{request:e.text,replyRoot:e.root??e.parent});return {queued:true,task:linked.id};
            }
            this.send(e.chat,e.root??e.id,'该任务当前等待咨询或需要核对；请到对应咨询话题继续讨论。');return {waiting:true};
          }
          if(e.mentioned)this.send(e.chat,e.root??e.id,'请回复具体任务的咨询话题；查看任务可说“查看任务”，新建可说“新任务：内容”。');return {unrouted:true};
        }
        const t=this.task(c.task);
        if(!['waiting','discussing'].includes(c.state) || ['cancelled','paused','uncertain'].includes(t.state)){
          this.send(e.chat,c.root,'该咨询当前不接受续跑；请由任务所有者检查状态。');return {closed:true};
        }
        this.run("UPDATE consults SET state='discussing' WHERE id=?",c.id);
        this.queue(c.task,'discuss',{sender:e.sender,text:e.text,consult:c.id,version:c.version},c.id);
        return {queued:true,task:c.task};
      }catch(err){this.send(e.chat,e.root??e.id,err.message);return {rejected:err.message};}
    });
  }
  nextJob() {
    // A bounded read-only retry keeps the original callback's FIFO position,
    // ahead of a continuation already saved behind that callback.
    const hasIntakeBarriers=!!this.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake_barriers'");
    const intakeBarrier=hasIntakeBarriers?`AND NOT (j.kind='conversation' AND json_extract(j.input,'$.continuationOf') IS NOT NULL
      AND EXISTS(SELECT 1 FROM awareness_intake_barriers incoming WHERE incoming.task=j.task AND incoming.state IN ('pending','blocked')))`:'';
    return this.one(`SELECT j.* FROM jobs j JOIN tasks t ON j.task=t.id WHERE j.state='pending'
        AND (t.state NOT IN ('cancelled','paused','uncertain','failed','waiting_approval')
          OR (t.state='waiting_approval' AND j.kind='conversation'
            AND json_extract(j.input,'$.consultationResult') IS NOT NULL
            AND EXISTS(SELECT 1 FROM meta decision WHERE decision.key='task:owner-decision:'||t.id)))
        AND (j.kind IN ('discuss','conversation') OR t.state='ready'
          OR (j.kind='group-observation' AND t.state='done'))
        AND NOT EXISTS(SELECT 1 FROM jobs active WHERE active.task=j.task AND active.state='running')
        AND NOT EXISTS(SELECT 1 FROM jobs blocked WHERE blocked.task=j.task AND blocked.state='waiting_approval')
        AND NOT (j.kind='conversation' AND json_extract(j.input,'$.continuationOf') IS NOT NULL
          AND EXISTS(SELECT 1 FROM meta hold WHERE hold.key='observation:hold:'||j.task))
        -- An unevaluated group fact must not be overtaken by a saved phase,
        -- even while its read-only assessment is waiting for a retry.
        AND NOT (j.kind='conversation' AND json_extract(j.input,'$.continuationOf') IS NOT NULL
          AND EXISTS(SELECT 1 FROM jobs observation WHERE observation.task=j.task
            AND observation.kind='group-observation' AND observation.state IN ('pending','running')))
        ${intakeBarrier}
        AND (j.kind<>'group-observation' OR NOT EXISTS(SELECT 1 FROM meta retry
          WHERE retry.key='observation:retry:'||j.id AND CAST(retry.value AS INTEGER)>?))
        AND NOT EXISTS(SELECT 1 FROM meta retry WHERE retry.key='reassignment:retry:'||j.id AND CAST(retry.value AS INTEGER)>?)
        ORDER BY CASE WHEN json_extract(j.input,'$.event.source')='owner-confirmation' THEN 0 ELSE 1 END,
          COALESCE(CASE WHEN j.kind='group-observation' THEN
            (SELECT MIN(phase.rowid) FROM jobs phase WHERE phase.task=j.task AND phase.state='pending'
              AND phase.kind='conversation' AND json_extract(phase.input,'$.continuationOf') IS NOT NULL)
            END,(SELECT original.rowid FROM meta retry JOIN jobs original
            ON original.id=json_extract(retry.value,'$.origin') AND original.task=j.task
            WHERE retry.key='readonly-result:'||j.id),j.rowid),
          CASE WHEN j.kind='group-observation' THEN 0 ELSE 1 END,j.rowid LIMIT 1`,Date.now(),Date.now());
  }
  claimJob() {
    return this.tx(()=>{
      const job=this.nextJob();
      if(job)this.run("UPDATE jobs SET state='running' WHERE id=?",job.id);return job;
    });
  }
  recover() {
    return this.tx(()=>{
      const rows=this.all("SELECT * FROM jobs WHERE state='running'");
      const observations=this.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observations'");
      for(const j of rows){
        let input;try{input=JSON.parse(j.input);}catch{input=null;}
        const observation=observations&&j.kind==='group-observation'&&input?.observation===true&&input.referenceOnly===true
          &&!input.event&&!input.consultationResult&&!input.continuationOf&&/^om_[\w-]+$/.test(input.observationMessage||'')
          &&this.one("SELECT job FROM group_observations WHERE job=? AND task=? AND message=? AND state='queued'",j.id,j.task,input.observationMessage);
        if(observation){
          // This separate worker is tool-free and cannot send. Its source is
          // re-read before the retry; preserve the original task's state.
          this.run("UPDATE jobs SET state='pending',error='只读观察中断，重试前重新核验来源' WHERE id=?",j.id);
        }else{
          this.run("UPDATE jobs SET state='uncertain',error='进程中断；执行可能已发生，禁止自动重试' WHERE id=?",j.id);
          this.run("UPDATE tasks SET state='uncertain' WHERE id=?",j.task);
        }
      }
      return rows.length;
    });
  }
  delivered(id,remote,app,onDelivered) {
    this.tx(()=>{
      const out=this.one('SELECT * FROM outbox WHERE id=?',id);
      this.run("UPDATE outbox SET state='sent',remote=?,error=NULL WHERE id=?",remote,id);
      if(out.consult && !out.root)this.run('UPDATE consults SET root=? WHERE id=?',remote,out.consult);
      const c=out.consult?this.consult(out.consult):this.one('SELECT * FROM consults WHERE root=? AND app=? AND chat=?',out.root,app,out.chat);
      this.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',app,remote,out.chat,c?.id??null,'bot',out.body,Date.now());
      onDelivered?.();
    });
  }
  close(){this.db.close();}
}
