import {randomUUID} from 'node:crypto';
// Persist only identifiers and delivery state. Public bodies are re-read on
// demand and are never stored in this queue.
const messageId=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const memberId=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);
const exact=(object,keys)=>object&&typeof object==='object'&&!Array.isArray(object)
  &&Object.keys(object).length===keys.length&&keys.every(key=>Object.hasOwn(object,key));

export class AwarenessQueue {
  constructor(store,config,{clock=Date.now,ttlMs=30*60*1000,capacity=2000,leaseMs=120000}={}){
    Object.assign(this,{s:store,c:config,clock,ttlMs,capacity,leaseMs});
    if(![ttlMs,capacity,leaseMs].every(x=>Number.isSafeInteger(x)&&x>0))throw Error('无效的群消息队列配置');
    store.db.exec(`CREATE TABLE IF NOT EXISTS awareness_intake(
      app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,sender TEXT NOT NULL,sender_type TEXT NOT NULL,
      created INTEGER NOT NULL,source TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL,outbox TEXT,error TEXT,claim_token TEXT,decision TEXT,
      mentions TEXT,mentioned INTEGER,PRIMARY KEY(app,chat,message));
      CREATE INDEX IF NOT EXISTS awareness_intake_pending ON awareness_intake(app,chat,state,retry_at,created);
      CREATE TABLE IF NOT EXISTS awareness_observation_pending(app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,
        task TEXT NOT NULL,evidence TEXT NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,claim_token TEXT,
        updated INTEGER NOT NULL,error TEXT,PRIMARY KEY(app,chat,message));
      CREATE TABLE IF NOT EXISTS awareness_bot_budget(app TEXT NOT NULL,chat TEXT NOT NULL,peer TEXT NOT NULL,root TEXT NOT NULL,
        message TEXT NOT NULL,hash TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(app,chat,message));
      CREATE TABLE IF NOT EXISTS awareness_intake_barriers(app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,
        task TEXT NOT NULL,delivery TEXT NOT NULL,root TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,
        PRIMARY KEY(app,chat,message,task));
      CREATE TABLE IF NOT EXISTS awareness_invalidated(app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,task TEXT NOT NULL,
        job TEXT NOT NULL,source_hash TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(app,chat,message,job));`);
    const columns=store.all('PRAGMA table_info(awareness_intake)').map(x=>x.name);
    if(!columns.includes('mentions'))store.db.exec('ALTER TABLE awareness_intake ADD COLUMN mentions TEXT');
    if(!columns.includes('mentioned'))store.db.exec('ALTER TABLE awareness_intake ADD COLUMN mentioned INTEGER');
    // Never reinterpret previously ignored messages as fresh work on upgrade.
    store.run("INSERT OR IGNORE INTO meta VALUES('awareness:enabled-at',?)",String(clock()));
  }
  enabledAt(){return Number(this.s.one("SELECT value FROM meta WHERE key='awareness:enabled-at'")?.value)||0;}
  enqueue(event,source){
    const c=this.c,now=this.clock();
    if(!event||event.app!==c.appId||event.chat!==c.chatId||event.chatType!=='group'
      ||!messageId(event.id)||!memberId(event.sender)||!['user','app'].includes(event.senderType)
      ||event.sender===c.botId||event.sender===c.appId||event.privateReply||event.sourceChat||event.sourceChatType
      ||!['platform-event','platform-history'].includes(source)||!Number.isSafeInteger(event.created)
      ||event.created<this.enabledAt()||event.created<(c.since||0)||event.created<now-this.ttlMs||event.created>now+30000)
      return {accepted:false,reason:'ineligible'};
    const ids=[...new Set((Array.isArray(event.mentions)?event.mentions:[]).map(x=>typeof x?.id==='string'?x.id:x?.id?.open_id).filter(memberId))];
    if(ids.includes(c.botId)){ids.splice(ids.indexOf(c.botId),1);ids.unshift(c.botId);}
    const mentions=JSON.stringify(ids.slice(0,16));
    const mentioned=event.mentioned===true?1:0;
    return atomic(this.s,()=>{
      this.sweep();
      this.s.run(`DELETE FROM awareness_intake WHERE app=? AND chat=? AND updated<? AND state IN ('done','expired')
        AND (outbox IS NULL OR EXISTS(SELECT 1 FROM outbox WHERE id=awareness_intake.outbox AND state IN ('sent','cancelled')))`,c.appId,c.chatId,now-this.ttlMs);
      const old=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,event.id);
      if(old){
        if(old.sender!==event.sender||old.sender_type!==event.senderType||old.created!==event.created)return {accepted:false,reason:'identity-conflict'};
        if(source==='platform-event'&&old.source!=='platform-event')this.s.run("UPDATE awareness_intake SET source='platform-event',mentions=?,mentioned=? WHERE app=? AND chat=? AND message=?",mentions,mentioned,c.appId,c.chatId,event.id);
        return {accepted:true,duplicate:true,state:old.state};
      }
      if(this.s.one('SELECT COUNT(*) n FROM awareness_intake WHERE app=? AND chat=?',c.appId,c.chatId).n>=this.capacity){
        this.s.run("INSERT INTO meta VALUES('awareness:overflow',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",String(now));
        return {accepted:false,reason:'overflow'};
      }
      this.s.run('INSERT INTO awareness_intake(app,chat,message,sender,sender_type,created,source,updated,mentions,mentioned) VALUES(?,?,?,?,?,?,?,?,?,?)',
        c.appId,c.chatId,event.id,event.sender,event.senderType,event.created,source,now,source==='platform-event'?mentions:null,source==='platform-event'?mentioned:null);
      this.addBarrier(event);
      return {accepted:true};
    });
  }
  addBarrier(event){
    const c=this.c,has=name=>!!this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name=?",name);
    if(!['conversation_deliveries','conversations','exchanges'].every(has))return;
    const registered=has('conversation_participants')?`OR (d.delivery='registered' AND d.remote_chat=? AND
      EXISTS(SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?))`:'';
    const rows=this.s.all(`SELECT DISTINCT v.task,d.outbox,d.root FROM conversation_deliveries d
      JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
      JOIN tasks t ON t.id=v.task AND t.owner=?
      JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
      JOIN outbox o ON o.id=d.outbox AND o.state='sent' AND o.remote=d.remote
      WHERE d.app=? AND d.chat=? AND d.remote IS NOT NULL AND o.chat=?
      AND x.state IN ('open','awaiting_final') AND x.last_sent IS NOT NULL AND x.deadline>?
      AND ((d.delivery='topic' AND d.peer=?) ${registered})
      AND EXISTS(SELECT 1 FROM jobs j WHERE j.task=v.task AND j.kind='conversation' AND j.state='pending'
        AND json_valid(j.input) AND json_extract(j.input,'$.continuationOf') IS NOT NULL)`,
      c.owner,c.appId,c.chatId,c.chatId,this.clock(),event.sender,...(registered?[c.chatId,event.sender]:[]));
    const tasks=[...new Set(rows.map(row=>row.task))];
    if(tasks.length!==1)return;
    const first=rows.find(row=>row.task===tasks[0]);
    this.s.run("INSERT OR IGNORE INTO awareness_intake_barriers VALUES(?,?,?,?,?,?,'pending',?)",
      c.appId,c.chatId,event.id,first.task,first.outbox,first.root,this.clock());
  }
  releaseBarrier(message){
    return this.s.run("UPDATE awareness_intake_barriers SET state='released' WHERE app=? AND chat=? AND message=? AND state='pending'",this.c.appId,this.c.chatId,message).changes;
  }
  blockBarrier(message){
    return this.s.run("UPDATE awareness_intake_barriers SET state='blocked' WHERE app=? AND chat=? AND message=? AND state='pending'",this.c.appId,this.c.chatId,message).changes;
  }
  sweep(){
    const c=this.c,now=this.clock(),cutoff=now-this.ttlMs;
    if(this.lastSweep&&now>=this.lastSweep&&now-this.lastSweep<15000)return 0;
    const count=atomic(this.s,()=>{
      const rows=this.s.all("SELECT message FROM awareness_intake WHERE app=? AND chat=? AND state IN ('pending','processing') AND created<?",c.appId,c.chatId,cutoff);
      if(rows.length){
        const key='awareness:expired-count',old=Number(this.s.one('SELECT value FROM meta WHERE key=?',key)?.value)||0;
        this.s.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,String(old+rows.length));
        this.s.run("UPDATE awareness_intake SET state='expired',lease_until=0,claim_token=NULL,error='expired',updated=? WHERE app=? AND chat=? AND state IN ('pending','processing') AND created<?",now,c.appId,c.chatId,cutoff);
        for(const row of rows)this.blockBarrier(row.message);
      }
      const expired=this.s.all("SELECT message FROM awareness_observation_pending WHERE app=? AND chat=? AND state IN ('pending','processing') AND created<?",c.appId,c.chatId,cutoff);
      this.s.run("UPDATE awareness_observation_pending SET state='blocked',error='expired',updated=?,lease_until=0,claim_token=NULL WHERE app=? AND chat=? AND state IN ('pending','processing') AND created<?",now,c.appId,c.chatId,cutoff);
      for(const row of expired)this.blockBarrier(row.message);
      // Expired work has passed its allowed replay window. Keep aggregate
      // diagnostics but free capacity; a linked undelivered outbox survives.
      this.s.run("DELETE FROM awareness_intake WHERE app=? AND chat=? AND state='expired' AND created<? AND outbox IS NULL",c.appId,c.chatId,cutoff);
      this.s.run('DELETE FROM awareness_bot_budget WHERE app=? AND chat=? AND created<?',c.appId,c.chatId,now-600000);
      return rows.length;
    });
    this.lastSweep=now;return count;
  }
  claim(){
    const c=this.c,now=this.clock();
    return atomic(this.s,()=>{
      this.sweep();
      const row=this.s.one(`SELECT * FROM awareness_intake WHERE app=? AND chat=? AND created>=? AND
        ((state='pending' AND retry_at<=?) OR (state='processing' AND lease_until<=?)) ORDER BY created,message LIMIT 1`,c.appId,c.chatId,now-this.ttlMs,now,now);
      if(!row)return null;
      const token=randomUUID();
      this.s.run("UPDATE awareness_intake SET state='processing',lease_until=?,updated=?,claim_token=? WHERE app=? AND chat=? AND message=?",now+this.leaseMs,now,token,c.appId,c.chatId,row.message);
      return {...row,state:'processing',lease_until:now+this.leaseMs,claim_token:token};
    });
  }
  reserveBot(message,token,peer,root,hash){
    const c=this.c,now=this.clock();
    if(!messageId(message)||!memberId(peer)||!messageId(root)||!/^[a-f0-9]{64}$/.test(hash||''))throw Error('机器人协作预算无效');
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT state,claim_token FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(row?.state!=='processing'||row.claim_token!==token)return false;
      const prior=this.s.one('SELECT * FROM awareness_bot_budget WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(prior)return prior.peer===peer&&prior.root===root&&prior.hash===hash;
      this.s.run('DELETE FROM awareness_bot_budget WHERE app=? AND chat=? AND created<?',c.appId,c.chatId,now-600000);
      if(this.s.one('SELECT 1 FROM awareness_bot_budget WHERE app=? AND chat=? AND peer=? AND root=? AND hash=?',c.appId,c.chatId,peer,root,hash)
        ||this.s.one('SELECT COUNT(*) n FROM awareness_bot_budget WHERE app=? AND chat=? AND peer=? AND root=?',c.appId,c.chatId,peer,root).n>=8)return false;
      this.s.run('INSERT INTO awareness_bot_budget VALUES(?,?,?,?,?,?,?)',c.appId,c.chatId,peer,root,message,hash,now);
      return true;
    });
  }
  deferObservation(message,token,task,evidence,{blocked=false}={}){
    const c=this.c,now=this.clock();
    if(!/^T-[\w-]+$/.test(task||'')||!Array.isArray(evidence)||!evidence.length||evidence.length>4
      ||!evidence.every(messageId)||new Set(evidence).size!==evidence.length)throw Error('待关联观察无效');
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(row?.state!=='processing'||row.claim_token!==token)return false;
      let decision;try{decision=JSON.parse(row.decision);}catch{throw Error('待关联观察缺少判断');}
      if(decision?.kind!=='followup'||decision.target?.kind!=='task'||decision.target.task!==task
        ||!evidence.every(id=>decision.evidence.some(x=>x.id===id)))throw Error('待关联观察与判断不一致');
      const old=this.s.one('SELECT * FROM awareness_observation_pending WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(old){if(old.task!==task||old.evidence!==JSON.stringify(evidence))throw Error('待关联观察绑定冲突');return true;}
      this.s.run('INSERT INTO awareness_observation_pending(app,chat,message,task,evidence,created,retry_at,updated,state,error) VALUES(?,?,?,?,?,?,?,?,?,?)',
        c.appId,c.chatId,message,task,JSON.stringify(evidence),row.created,now+5000,now,blocked?'blocked':'pending',blocked?'association-cancelled':null);return true;
    });
  }
  claimObservation(){
    const c=this.c,now=this.clock();
    return atomic(this.s,()=>{
      this.sweep();
      const row=this.s.one(`SELECT * FROM awareness_observation_pending WHERE app=? AND chat=?
        AND created>=? AND ((state='pending' AND retry_at<=?) OR (state='processing' AND lease_until<=?)) ORDER BY created,message LIMIT 1`,c.appId,c.chatId,now-this.ttlMs,now,now);
      if(!row)return null;const token=randomUUID();
      this.s.run("UPDATE awareness_observation_pending SET state='processing',claim_token=?,lease_until=?,updated=? WHERE app=? AND chat=? AND message=?",token,now+this.leaseMs,now,c.appId,c.chatId,row.message);
      return {...row,state:'processing',claim_token:token};
    });
  }
  finishObservation(message,token,{done=false,blocked=false}={}){
    const c=this.c,now=this.clock();return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_observation_pending WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(row?.state!=='processing'||row.claim_token!==token)return false;
      const delay=Math.min(300000,5000*2**Math.min(row.attempts,6));
      this.s.run('UPDATE awareness_observation_pending SET state=?,attempts=attempts+1,retry_at=?,lease_until=0,claim_token=NULL,updated=?,error=? WHERE app=? AND chat=? AND message=?',
        done?'done':blocked?'blocked':'pending',now+delay,now,done?null:blocked?'source-changed':'association-unavailable',c.appId,c.chatId,message);
      if(done)this.releaseBarrier(message);
      else if(blocked)this.blockBarrier(message);
      return true;
    });
  }
  // Source changes invalidate a decision, not the platform message identity.
  // A never-started observation may be archived and removed atomically. Once
  // an observation could have run or a send was attempted, preserve it for
  // reconciliation instead of guessing that no effect occurred.
  invalidate(message,{token=null,outboxId=null,deleted=false}={}){
    const c=this.c,now=this.clock();if(!messageId(message))throw Error('无效的群消息来源');
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(!row)return {status:'missing'};
      if(token&&(row.state!=='processing'||row.claim_token!==token))return {status:'stale-claim'};
      if(outboxId){
        if(row.outbox!==outboxId)return {status:'outbox-mismatch'};
        const out=this.s.one('SELECT * FROM outbox WHERE id=?',outboxId);
        if(!out||out.state!=='pending'||out.attempts!==0)return {status:'uncertain-send'};
        this.s.run("UPDATE outbox SET state='cancelled',error='群消息来源已变化，未发送' WHERE id=?",outboxId);
      }else if(row.outbox)return {status:'uncertain-send'};
      const table=this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observations'");
      const observation=table&&this.s.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      let removedObservation=false;
      if(observation){
        const job=this.s.one('SELECT * FROM jobs WHERE id=?',observation.job);
        const reports=this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='group_observation_reports'");
        const hasReport=reports&&this.s.one('SELECT job FROM group_observation_reports WHERE job=?',observation.job);
        if(observation.state!=='queued'||!job||job.state!=='pending'||hasReport){
          this.s.run("UPDATE awareness_intake SET state='blocked',claim_token=NULL,lease_until=0,error='source-changed-after-effect',updated=? WHERE app=? AND chat=? AND message=?",now,c.appId,c.chatId,message);
          this.blockBarrier(message);
          return {status:'blocked'};
        }
        this.s.run('INSERT OR IGNORE INTO awareness_invalidated VALUES(?,?,?,?,?,?,?)',c.appId,c.chatId,message,observation.task,observation.job,observation.event_hash,now);
        this.s.run('DELETE FROM group_observations WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
        this.s.run('DELETE FROM jobs WHERE id=? AND state=?',observation.job,'pending');
        removedObservation=true;
      }
      const deferred=this.s.one('SELECT state FROM awareness_observation_pending WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(deferred?.state==='processing'||deferred?.state==='done'&&!removedObservation){
        this.s.run("UPDATE awareness_intake SET state='blocked',claim_token=NULL,lease_until=0,error='source-changed-after-effect',updated=? WHERE app=? AND chat=? AND message=?",now,c.appId,c.chatId,message);
        this.blockBarrier(message);
        return {status:'blocked'};
      }
      this.s.run('DELETE FROM awareness_observation_pending WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      this.s.run('DELETE FROM awareness_bot_budget WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      this.s.run('UPDATE awareness_intake SET state=?,decision=NULL,outbox=NULL,claim_token=NULL,lease_until=0,retry_at=?,updated=?,error=? WHERE app=? AND chat=? AND message=?',
        deleted?'expired':'pending',now,now,deleted?'message-deleted':'source-changed',c.appId,c.chatId,message);
      if(deleted)this.blockBarrier(message);
      else this.s.run("UPDATE awareness_intake_barriers SET state='pending' WHERE app=? AND chat=? AND message=? AND state='released'",c.appId,c.chatId,message);
      return {status:deleted?'deleted':'reclassify'};
    });
  }
  remember(message,token,decision){
    const c=this.c,now=this.clock();
    // Store only verified IDs, hashes, and local task IDs, never group text.
    const allowed=['ignore','context','followup','new_task','ambiguous'];
    if(!exact(decision,['kind','replyNeeded','eventHash','evidence','complete','target'])||!allowed.includes(decision.kind)||typeof decision.replyNeeded!=='boolean'||typeof decision.complete!=='boolean'
      ||!Array.isArray(decision.evidence)||decision.evidence.length>12
      ||!decision.evidence.every(x=>exact(x,['id','hash'])&&messageId(x.id)&&/^[a-f0-9]{64}$/.test(x.hash||''))
      ||!/^[a-f0-9]{64}$/.test(decision.eventHash||'')
      ||(decision.target!==null&&(!exact(decision.target,['kind','root','task'])||!['public','task'].includes(decision.target.kind)
        ||!messageId(decision.target.root)||(decision.target.kind==='task'?!/^T-[\w-]+$/.test(decision.target.task||''):decision.target.task!==null))))
      throw Error('群感知决策记录无效');
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(!row||row.state!=='processing'||!token||row.claim_token!==token)return false;
      if(row.decision)return row.decision===JSON.stringify(decision);
      this.s.run('UPDATE awareness_intake SET decision=?,updated=? WHERE app=? AND chat=? AND message=?',JSON.stringify(decision),now,c.appId,c.chatId,message);
      return true;
    });
  }
  finish(message,{reply=null,token}={}){
    const c=this.c,now=this.clock();
    if(reply!==null&&(typeof reply!=='string'||!reply.trim()||reply.length>12000
      ||/<\/?at\b|\[agent-collab:v1\]|@_user_|@_all\b/i.test(reply)))throw Error('群感知回复格式无效');
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(!row||row.state!=='processing'||!token||row.claim_token!==token)return {finished:false};
      if(row.created<now-this.ttlMs){this.s.run("UPDATE awareness_intake SET state='expired',updated=?,lease_until=0,error='expired' WHERE app=? AND chat=? AND message=?",now,c.appId,c.chatId,message);this.blockBarrier(message);return {finished:false,expired:true};}
      // Decision and one stable outbox UUID commit together. Uncertain sends
      // retain the original outbox and never create a second one.
      const out=reply===null?null:this.s.send(c.chatId,message,reply);
      this.s.run("UPDATE awareness_intake SET state='done',updated=?,lease_until=0,claim_token=NULL,outbox=?,error=NULL WHERE app=? AND chat=? AND message=?",now,out,c.appId,c.chatId,message);
      if(!this.s.one("SELECT message FROM awareness_observation_pending WHERE app=? AND chat=? AND message=? AND state IN ('pending','processing')",c.appId,c.chatId,message))this.releaseBarrier(message);
      return {finished:true,outbox:out};
    });
  }
  retry(message,token){
    const c=this.c,now=this.clock();
    return atomic(this.s,()=>{
      const row=this.s.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',c.appId,c.chatId,message);
      if(!row||row.state!=='processing'||!token||row.claim_token!==token)return false;
      const delay=Math.min(5*60*1000,5000*2**Math.min(row.attempts,6));
      this.s.run("UPDATE awareness_intake SET state='pending',attempts=attempts+1,retry_at=?,lease_until=0,claim_token=NULL,updated=?,error='assessment-unavailable' WHERE app=? AND chat=? AND message=?",now+delay,now,c.appId,c.chatId,message);
      return true;
    });
  }
}
