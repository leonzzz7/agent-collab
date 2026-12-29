import {randomUUID,createHash} from 'node:crypto';
import {resultDeliveryStatus} from './result-delivery.mjs';
import {explicitlyAddressesBaymax} from './awareness-input.mjs';
// A collaboration month is a fixed 30 days, measured from initial request.
export const EXCHANGE_TTL_MS=30*24*60*60*1000;
const marker='\n[agent-collab:v1]';
const identity=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const hash=x=>createHash('sha256').update(x.trim().replace(/\s+/g,' ')).digest('hex');
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);
export function decode(text){
  const at=text.lastIndexOf(marker);if(at<0)return {body:text,envelope:null};
  try {const e=JSON.parse(text.slice(at+marker.length));
    if(!['request','reply','close','receipt'].includes(e.kind)||typeof e.exchange!=='string'||e.exchange.length>100||typeof e.message!=='string'||e.message.length>100||!identity(e.to)||typeof e.expectsReply!=='boolean'||!Number.isSafeInteger(e.turn)||e.turn<0||!Number.isFinite(e.deadline))throw Error();
    return {body:text.slice(0,at),envelope:e};
  }catch{return {body:text,envelope:null,invalid:true};}
}
export class Conversations {
  constructor(store,config,{reactionAcknowledgements=false}={}){
    this.s=store;this.c=config;this.reactionAcknowledgements=reactionAcknowledgements;
    store.db.exec(`CREATE TABLE IF NOT EXISTS conversations(app TEXT,chat TEXT,root TEXT,task TEXT NOT NULL REFERENCES tasks(id),PRIMARY KEY(app,chat,root));
      CREATE TABLE IF NOT EXISTS conversation_messages(app TEXT,chat TEXT,id TEXT,root TEXT,sender TEXT,sender_type TEXT,body TEXT,created INTEGER,PRIMARY KEY(app,id));
      CREATE TABLE IF NOT EXISTS exchanges(app TEXT,chat TEXT,root TEXT,id TEXT,peer TEXT,state TEXT,last_sent TEXT,last_received TEXT,turn INTEGER,deadline INTEGER,hash TEXT,PRIMARY KEY(app,chat,id));
      CREATE TABLE IF NOT EXISTS group_roles(app TEXT,chat TEXT,member TEXT,sender_type TEXT,body TEXT,source TEXT,updated INTEGER,confirmation TEXT,PRIMARY KEY(app,chat,member));
      CREATE TABLE IF NOT EXISTS local_topics(app TEXT,request_id TEXT,task TEXT,request TEXT,outbox TEXT,root TEXT,PRIMARY KEY(app,request_id));`);
    store.db.exec(`CREATE TABLE IF NOT EXISTS exchange_parents(app TEXT,chat TEXT,child TEXT,parent TEXT,PRIMARY KEY(app,chat,child));
      CREATE TABLE IF NOT EXISTS conversation_deliveries(app TEXT,outbox TEXT PRIMARY KEY,chat TEXT,root TEXT,exchange_id TEXT,peer TEXT,delivery TEXT,remote TEXT);`);
    if(!store.all('PRAGMA table_info(conversation_deliveries)').some(x=>x.name==='remote_chat'))store.db.exec('ALTER TABLE conversation_deliveries ADD COLUMN remote_chat TEXT');
    if(!store.all('PRAGMA table_info(conversation_deliveries)').some(x=>x.name==='target_root'))store.db.exec('ALTER TABLE conversation_deliveries ADD COLUMN target_root TEXT');
  }
  directReply(e){
    if(e.chatType!=='p2p'||!identity(e.sender))return null;
    const wire=decode(e.text).envelope;
    const rows=this.s.all(`SELECT d.*,x.last_sent,x.state FROM conversation_deliveries d
      JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
      WHERE d.app=? AND d.peer=? AND d.delivery='private' AND d.remote IS NOT NULL AND x.state IN ('open','awaiting_final') AND x.last_sent IS NOT NULL
      AND d.rowid=(SELECT MAX(latest.rowid) FROM conversation_deliveries latest WHERE latest.app=d.app AND latest.exchange_id=d.exchange_id)`,e.app,e.sender);
    const matched=rows.filter(d=>d.remote_chat===e.chat&&(wire?(wire.exchange===d.exchange_id&&wire.inReplyTo===d.last_sent):[e.root,e.parent].includes(d.remote)));
    const ids=new Set(matched.map(d=>d.exchange_id));if(ids.size!==1)return null;
    const d=matched[0];
    return {...e,sourceChat:e.chat,sourceChatType:e.chatType,chat:d.chat,root:d.root,parent:null,mentioned:true,privateReply:true,directExchange:d.exchange_id};
  }
  stopAncestors(chat,root,child){
    for(let i=0;i<(this.c.exchangeBudget||8);i++){
      const link=this.s.one('SELECT parent FROM exchange_parents WHERE app=? AND chat=? AND child=?',this.c.appId,chat,child);if(!link)break;
      const p=this.s.one('SELECT * FROM exchanges WHERE app=? AND chat=? AND id=?',this.c.appId,chat,link.parent);
      if(p?.state==='open'){
        const message=randomUUID(),turn=p.turn+1,channel=this.s.one('SELECT delivery FROM conversation_deliveries WHERE app=? AND exchange_id=? ORDER BY rowid DESC LIMIT 1',this.c.appId,p.id)?.delivery||'topic';
        const body='第三方咨询已达到往返限制，本次自动讨论结束。';
        const envelope={exchange:p.id,message,inReplyTo:p.last_received,to:p.peer,kind:'close',expectsReply:false,turn,deadline:p.deadline};
        const text=(channel==='topic'?`<at user_id="${p.peer}">协作对象</at>\n`:'')+body+marker+JSON.stringify(envelope);
        const out=channel==='private'?this.s.sendDirect(p.peer,text):this.s.send(chat,root,text);
        this.s.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery) VALUES(?,?,?,?,?,?,?)',this.c.appId,out,chat,root,p.id,p.peer,channel);
        this.s.run("UPDATE exchanges SET state='closed',last_sent=?,turn=? WHERE app=? AND chat=? AND id=?",message,turn,this.c.appId,chat,p.id);
      }
      child=link.parent;
    }
  }
  localStart({requestId,title,request},derived=false){
    if(typeof requestId!=='string'||!requestId.trim()||requestId.length>100||typeof request!=='string'||!request.trim()||request.length>16000)throw Error('需要 requestId 和完整 request（最多16000字）');
    if(this.c.runtime!=='codex')throw Error('话题协作当前仅支持 Codex');
    return atomic(this.s,()=>{
      const old=this.s.one('SELECT * FROM local_topics WHERE app=? AND request_id=?',this.c.appId,requestId);
      if(old){if(old.request!==request)throw Error('requestId 已用于其他内容');return this.localStatus(old.task);}
      const task=this.s.createTask({title:(title||request).slice(0,80),project:this.c.project,runtime:this.c.runtime,owner:this.c.owner});
      const visible=task.title.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]');
      const out=this.s.send(this.c.chatId,null,derived
        ?'独立任务 '+task.id+' · '+visible+'\n后续可以引用这条消息继续。'
        :`${visible}｜本机 Codex 发起的协作`);
      this.s.run('INSERT INTO local_topics VALUES(?,?,?,?,?,NULL)',this.c.appId,requestId,task.id,request,out);
      return this.localStatus(task.id);
    });
  }
  localStatus(task){
    const t=this.s.task(task),local=this.s.one('SELECT root,outbox FROM local_topics WHERE app=? AND task=?',this.c.appId,task);
    const root=local?.root||this.s.one('SELECT root FROM conversations WHERE app=? AND chat=? AND task=?',this.c.appId,this.c.chatId,task)?.root;
    if(!local&&!root)throw Error('不是本应用的话题');
    let executionProgress=null,resultDelivery=[];
    if(this.s.all('PRAGMA table_info(jobs)').some(x=>x.name==='progress')){
      const rows=this.s.all('SELECT id,progress FROM jobs WHERE task=? ORDER BY rowid DESC LIMIT 12',task);
      const parsed=rows.flatMap(row=>{
        try{const progress=JSON.parse(row.progress);return progress?.version===1&&typeof progress.run==='string'?[{...row,progress}]:[];}catch{return [];}
      });
      const recent=parsed[0];
      if(recent){
        const deliveries=parsed.filter(row=>row.progress.run===recent.progress.run).flatMap(row=>resultDeliveryStatus(this.s,row.id));
        resultDelivery=[...new Map(deliveries.map(out=>[out.id,out])).values()];
      }
      const latest=parsed.find(row=>row.id===rows[0]?.id);
      if(latest){
        const progress=latest.progress,checkpoint=progress.checkpoint;
        executionProgress={job:latest.id,run:progress.run,phase:progress.phase,mode:progress.mode,
          checkpoint:checkpoint?{status:checkpoint.status,summary:checkpoint.summary,
            remaining:checkpoint.remaining,uncertain:checkpoint.uncertain}:null,
          deliveryIds:resultDelivery.map(out=>out.id)};
      }
    }
    return {task,state:t.state,root:root||null,delivery:local?this.s.one('SELECT state,error FROM outbox WHERE id=?',local.outbox):null,
      executionProgress,resultDelivery,
      jobs:this.s.all('SELECT id,kind,state,error FROM jobs WHERE task=? ORDER BY rowid',task),
      // Stored task.state is not evidence of a live executor or a delivered report.
      activeJobs:this.s.all("SELECT id,kind,state FROM jobs WHERE task=? AND state IN ('pending','running')",task),
      awaitingResults:root?this.s.all("SELECT id,peer,state,deadline FROM exchanges WHERE app=? AND chat=? AND root=? AND state IN ('open','awaiting_final') AND last_sent IS NOT NULL",this.c.appId,this.c.chatId,root).map(x=>({...x,deadlineExpired:x.deadline<Date.now()})):[],
      messages:root?this.s.all('SELECT sender,sender_type,body FROM conversation_messages WHERE app=? AND chat=? AND root=? ORDER BY rowid DESC LIMIT 20',this.c.appId,this.c.chatId,root).reverse():[]};
  }
  localFollow({task,requestId,request}){
    if(typeof requestId!=='string'||!requestId.trim()||requestId.length>100||typeof request!=='string'||!request.trim()||request.length>16000)throw Error('需要 requestId 和完整 request');
    return atomic(this.s,()=>{
      const status=this.localStatus(task);if(!status.root)throw Error('话题尚未送达');
      const id='local:'+requestId,old=this.s.one('SELECT * FROM conversation_messages WHERE app=? AND id=?',this.c.appId,id);
      if(old){if(old.root!==status.root||old.body!==request)throw Error('requestId 已用于其他内容');return status;}
      if(this.s.task(task).owner!==this.c.owner)throw Error('话题的本人绑定已变化');
      if(['paused','cancelled','uncertain','waiting_approval'].includes(status.state))throw Error('话题已暂停，先核对状态');
      if(status.state==='failed'){
        const active=this.s.one("SELECT id FROM jobs WHERE task=? AND state IN ('running','uncertain','waiting_approval')",task);
        const hasProgress=this.s.all('PRAGMA table_info(jobs)').some(x=>x.name==='progress');
        const previous=this.s.one('SELECT id'+(hasProgress?',progress':'')+" FROM jobs WHERE task=? AND state='failed' ORDER BY rowid DESC LIMIT 1",task);
        const retry=previous&&this.s.one('SELECT value FROM meta WHERE key=?','readonly-result:'+previous.id);
        const closed=previous&&(previous.progress?JSON.parse(previous.progress).executor:retry?JSON.parse(retry.value).executor:null)?.state==='closed';
        const exiting=hasProgress&&this.s.one("SELECT id FROM jobs WHERE task=? AND json_extract(progress,'$.executor.state')='running'",task);
        if(active||exiting||!closed)throw Error('原执行器尚未确认退出，先核对状态');
        // A fresh local owner instruction replaces old queued execution,
        // matching the failed-topic recovery used by an explicit owner @.
        this.s.run(`UPDATE jobs SET state='cancelled',error='已由失败后的本人本机新指令替代，未重放旧任务'
          WHERE task=? AND state='pending' AND json_extract(input,'$.consultationResult') IS NULL
          AND (kind='execute' OR json_extract(input,'$.continuationOf') IS NOT NULL
            OR (json_extract(input,'$.event.sender')=? AND json_extract(input,'$.event.senderType') IN ('user','local')))`,task,this.c.owner);
        this.s.run("UPDATE tasks SET state='ready' WHERE id=?",task);
      }
      this.queueLocal(task,status.root,id,request);return this.localStatus(task);
    });
  }
  queueLocal(task,root,id,text){
    const event={app:this.c.appId,chat:this.c.chatId,id,root,sender:this.c.owner,senderType:'local',source:'local-cli',text,mentioned:false};
    this.record(event,root,text);return this.s.queue(task,'conversation',{event,replyRoot:root,exchange:null,terminal:false});
  }
  route(e){
    for(const id of [e.root,e.parent,e.thread,e.id].filter(Boolean)){
      const row=this.s.one('SELECT * FROM conversations WHERE app=? AND chat=? AND root=?',e.app,e.chat,id);
      if(row)return row;
      const m=this.s.one('SELECT root FROM conversation_messages WHERE app=? AND chat=? AND id=?',e.app,e.chat,id);
      if(m){const r=this.s.one('SELECT * FROM conversations WHERE app=? AND chat=? AND root=?',e.app,e.chat,m.root);if(r)return r;}
    }return null;
  }
  privateEvent(e){
    const existing=this.route(e);
    const parsed=decode(e.text);
    if(existing&&!parsed.envelope&&!parsed.invalid)return {event:{...e,root:existing.root,mentioned:true}};
    // References to approvals, group consultations or unknown messages cannot
    // silently enter the ordinary private conversation.
    if(e.root||e.parent||e.thread||parsed.envelope||parsed.invalid){
      if(!this.s.one('SELECT id FROM messages WHERE app=? AND id=?',e.app,e.id))this.s.tx(()=>{
        this.s.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)',e.app,e.id,e.chat,null,e.sender,e.text,Date.now());
        this.s.send(e.chat,null,this.c.replyTone==='baymax'
          ?'我还没找到这条消息对应的私聊任务。想接着上次做的话，引用我当时的回复就好。想开始新任务，直接告诉我就行。'
          :'这条引用没有对应的私聊任务。请引用原任务的回复，或直接发送新任务内容。');
      });
      return {ignored:'unmatched-private-reference'};
    }
    const fresh=/^(?:新任务[：:]\s*|\/new\s+)\S/.test(e.text);
    const root=fresh?null:this.s.one("SELECT value FROM meta WHERE key='private:root'")?.value;
    return {event:{...e,root:root||null,mentioned:true,privateNewTopic:fresh||!root}};
  }
  seedBots(items){
    for(const b of items)if(identity(b.bot_id))this.s.run('INSERT OR IGNORE INTO group_roles VALUES(?,?,?,?,?,?,?,?)',this.c.appId,this.c.chatId,b.bot_id,'app',b.bot_name||'bot','platform:group-bots',Date.now(),'platform-identity-owner-unknown');
  }
  roles(){return this.s.all('SELECT member,sender_type,body,source,updated,confirmation FROM group_roles WHERE app=? AND chat=?',this.c.appId,this.c.chatId);}
  remember(e){
    const role=e.text.match(/^(?:\/role\s+|我(?:主要)?负责)([\s\S]+)$/);if(!role)return false;
    this.s.run('INSERT INTO group_roles VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(app,chat,member) DO UPDATE SET body=excluded.body,source=excluded.source,updated=excluded.updated,confirmation=excluded.confirmation',e.app,e.chat,e.sender,e.senderType,role[1].slice(0,2000),e.id,Date.now(),e.senderType==='user'?'self-declared':'bot-self-declared-not-owner-verified');
    return true;
  }
  record(e,root,body){this.s.run('INSERT OR IGNORE INTO conversation_messages VALUES(?,?,?,?,?,?,?,?)',e.app,e.chat,e.id,root,e.sender,e.senderType,body,Date.now());}
  receive(e,{resume=false,awarenessAssignment=false}={}){
    if(!['user','app'].includes(e.senderType)||e.sender===this.c.botId||e.sender===this.c.appId)return {ignored:'self-or-unknown'};
    const parsed=decode(e.text);let wire=parsed.envelope,matchedPlain=false;
    if(!identity(e.sender))return {ignored:'unresolved-platform-sender'};
    const existing=this.route(e);
    // Only verified group-awareness intake may admit a natural-name request.
    // The platform mention field remains the actual platform evidence.
    if(awarenessAssignment&&(e.app!==this.c.appId||e.chat!==this.c.chatId||e.chatType!=='group'
      ||e.senderType!=='user'||e.root||e.parent||e.privateReply||e.sourceChat||e.sourceChatType
      ||e.mentioned||wire||parsed.invalid||!/^om_[\w-]+$/.test(e.id||'')
      ||!explicitlyAddressesBaymax(e.text)))return {ignored:'invalid-awareness-assignment'};
    // A non-protocol participant may answer an explicit outstanding question. Never
    // wake on unrelated bot traffic or select the latest task by sender alone.
    if(!wire&&!parsed.invalid&&existing){
      const pending=this.s.all("SELECT * FROM exchanges WHERE app=? AND chat=? AND root=? AND peer=? AND state IN ('open','awaiting_final') AND last_sent IS NOT NULL",e.app,e.chat,existing.root,e.sender);
      const matched=pending.filter(x=>{
        const deliveries=this.s.all('SELECT remote,delivery FROM conversation_deliveries WHERE app=? AND exchange_id=? ORDER BY rowid DESC LIMIT 1',e.app,x.id);
        return e.privateReply?x.id===e.directExchange:deliveries.some(d=>d.delivery==='topic'&&d.remote&&(e.senderType!=='app'||e.parent===d.remote));
      });
      if(matched.length===1){matchedPlain=true;const x=matched[0];wire={exchange:x.id,message:e.id,inReplyTo:x.last_sent,kind:'close',expectsReply:false,turn:x.turn+1,deadline:x.deadline};}
    }
    const notice=e.senderType==='app'&&e.mentioned&&!wire&&!parsed.invalid;
    if(e.senderType==='app' && ((!e.mentioned&&!matchedPlain)||(!wire&&!notice)))return {ignored:'unaddressed-bot'};
    if(!e.mentioned&&!existing&&!awarenessAssignment&&!/^\/role |^我(主要)?负责/.test(e.text))return {ignored:'unrelated'};
    return this.s.tx(()=>{
      if(this.s.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',e.app,e.id)||this.s.one('SELECT id FROM messages WHERE app=? AND id=?',e.app,e.id))return {duplicate:true};
      let root=existing?.root||e.root||e.parent||e.id;
      if(notice){
        const recent=this.s.all('SELECT body FROM conversation_messages WHERE app=? AND chat=? AND root=? AND sender=? AND created>?',e.app,e.chat,root,e.sender,Date.now()-600000);
        if(recent.some(m=>hash(m.body)===hash(parsed.body)))return {ignored:'duplicate-notice'};
        if(recent.length>=8)return {ignored:'notice-budget'};
      }
      this.record(e,root,parsed.body);
      if(e.senderType==='app')this.s.run('INSERT OR IGNORE INTO group_roles VALUES(?,?,?,?,?,?,?,?)',e.app,e.chat,e.sender,'app','群内协作机器人',e.id,Date.now(),'platform-sender-owner-unknown');
      if(!e.privateReply&&this.remember(e)){if(e.senderType==='user')this.s.send(e.chat,root,'已更新你的职责介绍。');return {role:true};}
      if(parsed.invalid)return {ignored:'invalid-envelope'};
      let exchange=null,terminal=false;
      let continuation=null;
      if(wire){
        exchange=this.s.one('SELECT * FROM exchanges WHERE app=? AND chat=? AND id=?',e.app,e.chat,wire.exchange);
        if(exchange && (exchange.root!==root||exchange.peer!==e.sender||exchange.state==='closed'))return {ignored:'closed-or-mismatched-exchange'};
        const delivery=exchange?.last_sent?this.s.one('SELECT delivery FROM conversation_deliveries WHERE app=? AND exchange_id=? ORDER BY rowid DESC LIMIT 1',e.app,exchange.id):null;
        if(delivery&&delivery.delivery!==(e.privateReply?'private':'topic'))return {ignored:'delivery-mismatch'};
        if(wire.kind==='receipt')return {ignored:'receipt'};
        if(!exchange){
          if(wire.kind!=='request'||!wire.expectsReply||wire.inReplyTo)return {ignored:'unsolicited-reply'};
          if(wire.deadline<=Date.now()||wire.turn>=(this.c.exchangeBudget||8))return {ignored:'expired'};
          this.s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',e.app,e.chat,root,wire.exchange,e.sender,'open',null,wire.message,wire.turn,Math.min(wire.deadline,Date.now()+EXCHANGE_TTL_MS),hash(parsed.body));
        }else{
          if(wire.inReplyTo!==exchange.last_sent||!exchange.last_sent||wire.turn<=exchange.turn)return {ignored:'unmatched-reply'};
          // Deadline/budget limit further questions, not the one correlated final.
          // A late final consumes last_sent atomically and cannot open another exchange.
          const final=!wire.expectsReply||wire.kind==='close';
          if(wire.deadline>Date.now()+EXCHANGE_TTL_MS)return {ignored:'invalid-deadline'};
          if(!final&&(exchange.state==='awaiting_final'||Date.now()>exchange.deadline)){
            this.s.run("UPDATE exchanges SET state='awaiting_final' WHERE app=? AND chat=? AND id=?",e.app,e.chat,wire.exchange);
            return {waiting:true,reason:'deadline-awaiting-final'};
          }
          if(!final&&(wire.turn>=(this.c.exchangeBudget||8)||hash(parsed.body)===exchange.hash)){
            this.s.run("UPDATE exchanges SET state='closed' WHERE app=? AND chat=? AND id=?",e.app,e.chat,wire.exchange);
            this.stopAncestors(e.chat,root,wire.exchange);
            this.s.send(e.chat,root,'本次 Agent 往返已停止：达到时限、轮数或出现重复内容。新问题可在此话题继续。');return {closed:true};
          }
          this.s.run('UPDATE exchanges SET last_sent=NULL,last_received=?,turn=?,hash=? WHERE app=? AND chat=? AND id=?',wire.message,wire.turn,hash(parsed.body),e.app,e.chat,wire.exchange);
        }
        if(!wire.expectsReply||wire.kind==='close'){
          this.s.run("UPDATE exchanges SET state='closed' WHERE app=? AND chat=? AND id=?",e.app,e.chat,wire.exchange);
          const parent=this.s.one('SELECT parent FROM exchange_parents WHERE app=? AND chat=? AND child=?',e.app,e.chat,wire.exchange);
          if(parent){
            continuation=parent.parent;
            this.s.run('UPDATE exchanges SET turn=MAX(turn,?) WHERE app=? AND chat=? AND id=?',wire.turn,e.app,e.chat,continuation);
          }
          // A child final resumes the waiting parent, not a fresh unrelated exchange.
          terminal=true;
        }
      }
      let task=existing?this.s.task(existing.task):this.s.resolveTask(e);
      if(!task){task=this.s.createTask({title:parsed.body.slice(0,80)||'群协作',project:this.c.project,runtime:this.c.runtime,owner:this.c.owner});}
      this.s.run('INSERT OR IGNORE INTO conversations VALUES(?,?,?,?)',e.app,e.chat,root,task.id);
      this.s.run('INSERT OR IGNORE INTO task_threads VALUES(?,?,?,?)',e.app,e.chat,root,task.id);
      if(this.c.chatType==='p2p'&&e.privateNewTopic)this.s.run("INSERT INTO meta VALUES('private:root',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",root);
      // A new explicit instruction from the bound owner starts a fresh turn on
      // the failed topic. Keep the original session; never replay old jobs.
      const failedAt=Number(this.s.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+task.id)?.value);
      const recover=task.state==='failed'&&e.senderType==='user'&&e.sender===task.owner&&e.sender===this.c.owner&&e.mentioned&&!wire&&!e.privateReply
        &&failedAt>0&&Number(e.created)>failedAt
        &&!this.s.one("SELECT id FROM jobs WHERE task=? AND state IN ('running','waiting_approval')",task.id);
      if(task.state==='cancelled'||(!resume&&!recover&&['paused','uncertain','failed','waiting_approval'].includes(task.state))){
        if(e.senderType==='user'&&e.mentioned&&!e.privateReply){
          const reason={
            failed:'上轮执行失败。请当前安装者在原话题 @我发送新指令，我会沿用上下文恢复；失败前的旧消息或时间不可核验的消息不会自动恢复，若上一轮仍在退出请稍后再试。',
            paused:'任务已暂停。安装者可发送“已核对，继续这个任务”恢复。',
            uncertain:'上轮进程意外中断，执行结果待核对。请安装者核对后发送“已核对，继续这个任务”。',
            waiting_approval:'旧私聊审批已停用。当前操作仍未获授权，请本人在新的任务话题明确处理范围，不会从旧审批恢复执行。',
            cancelled:'任务已取消。请在新的群话题发布任务；私聊可用 /new 内容建立新任务。'
          }[task.state];
          const mention=this.c.chatType==='p2p'?'':`<at user_id="${e.sender}">任务发起人</at>\n`;
          this.s.send(e.chat,root,`${mention}${task.id}：${reason}`);
        }
        return {blocked:task.state};
      }
      if(recover)this.s.run("UPDATE jobs SET state='cancelled',error='已由失败后的新指令替代，未重放旧任务' WHERE task=? AND state='pending' AND json_extract(input,'$.consultationResult') IS NULL",task.id);
      this.s.run("UPDATE tasks SET state='ready' WHERE id=?",task.id);
      this.s.queue(task.id,'conversation',{event:{...e,text:parsed.body},replyRoot:root,exchange:continuation||(terminal?null:(wire?.exchange||null)),terminal,notice});
      if(e.senderType==='user'&&!e.privateReply&&!this.reactionAcknowledgements){
        const acknowledgment=this.c.replyTone==='baymax'?'任务我收到了。 (●—●)':'已收到，正在处理这个话题。';
        this.s.send(e.chat,root,acknowledgment);
      }
      return {queued:true,task:task.id,...(recover?{resumed:true}:{}),...(terminal?{closed:true}:{})};
    });
  }
  context(input){return {localBinding:{owner:this.c.owner,ownerName:this.c.ownerName||null,bot:this.c.botId,source:this.c.ownerSource||'local-paired-config'},sender:{id:input.event.sender,type:input.event.senderType,installer:input.event.sender===this.c.owner},event:input.event,exchange:input.exchange,roles:this.roles(),history:this.s.all('SELECT id,sender,sender_type,body FROM conversation_messages WHERE app=? AND chat=? AND root=? ORDER BY rowid DESC LIMIT 30',this.c.appId,this.c.chatId,input.replyRoot).reverse()};}
  replyOrigin(task,input){
    const e=input.event,c=this.c;
    if(!input.notice||input.terminal||input.exchange||input.referenceOnly||!e||e.senderType!=='app'||e.mentioned!==true
      ||e.app!==c.appId||e.chat!==c.chatId||c.chatType==='p2p'||e.chatType==='p2p'||e.privateReply||e.sourceChat||e.sourceChatType
      ||!identity(e.sender)||[c.botId,c.appId].includes(e.sender)||!/^om_[\w-]+$/.test(e.id||'')
      ||![undefined,'platform-event','platform-history'].includes(e.source)||typeof e.text!=='string')return null;
    const parsed=decode(e.text);if(parsed.envelope||parsed.invalid)return null;
    const recorded=this.s.one('SELECT * FROM conversation_messages WHERE app=? AND chat=? AND id=?',c.appId,c.chatId,e.id);
    const route=this.s.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,input.replyRoot);
    if(!recorded||recorded.root!==input.replyRoot||recorded.sender!==e.sender||recorded.sender_type!=='app'
      ||recorded.body!==parsed.body||route?.task!==task.id)return null;
    const quote=[...recorded.body.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'').replace(/<\/?at\b[^>]*>/gi,'')
      .replace(/@_user_[\w-]+|@_all\b/g,'').replace(/\s+/g,' ').trim()].slice(0,240).join('');
    return {message:e.id,peer:e.sender,quote};
  }
  sendBotReply(task,input,body,presentation){
    const origin=this.replyOrigin(task,input),s=this.s,c=this.c,root=input.replyRoot;
    if(!origin)return s.send(c.chatId,root,body,null,presentation);
    // Completion can be observed twice after a reconnect. A stored outbox row
    // keeps the original UUID/target even when its delivery is still pending.
    if(s.one('SELECT id FROM outbox WHERE chat=? AND root=? AND reply_to=? AND reply_peer=?',c.chatId,root,origin.message,origin.peer))return null;
    const out=s.send(c.chatId,root,body,null,presentation);s.addressReply(out,origin.message,origin.peer,origin.quote);
    return out;
  }
  complete(task,input,result,job=null){
    let output;try{output=JSON.parse(result.text.replace(/^```(?:json)?\s*|\s*```$/g,''));}catch{throw Error('Agent 未返回有效协作结果，未发送未经确认的消息');}
    if(typeof output.reply!=='string'||output.reply.length>20000)throw Error('协作回复格式无效');
    const s=this.s,c=this.c,root=input.replyRoot;
    if(input.referenceOnly&&output.next)throw Error('公开参考澄清不能发起协作或恢复其他任务');
    if((input.terminal||input.notice) && output.next)throw Error('结束消息不能触发新的自动往返');
    if(output.next && (!identity(output.next.recipient)||output.next.recipient===c.botId||typeof output.next.body!=='string'||!output.next.body.trim()||output.next.body.length>16000||![undefined,null,'topic','private'].includes(output.next.channel)))throw Error('协作请求缺少有效接收方、正文或投递渠道');
    if(output.next?.chat!=null&&(!/^oc_[\w-]+$/.test(output.next.chat)||output.next.channel!=='topic'))throw Error('跨群咨询需要有效目标群及 topic 通道');
    if(output.next?.recipients!=null){
      const peers=output.next.recipients;
      if(!Array.isArray(peers)||!peers.length||peers.length>8||new Set(peers).size!==peers.length
        ||!peers.every(peer=>identity(peer)&&peer!==c.botId)||!peers.includes(output.next.recipient)
        ||output.next.channel!=='topic'||!this.validateRegistered)throw Error('普通群协作缺少已核验参与者或 topic 通道');
      const target=output.next.chat||c.chatId;this.validateRegistered(target,peers);
      const key='registered:request:'+c.appId+':'+c.chatId+':'+input.event.id;
      if(s.one('SELECT value FROM meta WHERE key=?',key))return;
      const exchange=randomUUID();
      s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',c.appId,c.chatId,root,exchange,output.next.recipient,'open','registered:'+exchange,null,0,Date.now()+EXCHANGE_TTL_MS,hash(output.next.body));
      const safeBody=output.next.body.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]').replace(/<\/?at\b[^>]*>/gi,'[提及]');
      const body=peers.map(peer=>`<at user_id="${peer}">协作参与者</at>`).join(' ')+'\n'+safeBody;
      const out=s.send(target,target===c.chatId?root:null,body);
      s.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote_chat,target_root) VALUES(?,?,?,?,?,?,'registered',?,?)",c.appId,out,c.chatId,root,exchange,output.next.recipient,target,target===c.chatId?root:null);
      for(const peer of peers)s.run('INSERT INTO conversation_participants(outbox,peer) VALUES(?,?)',out,peer);
      s.run('INSERT INTO meta VALUES(?,?)',key,out);return out;
    }
    const cross=output.next?.chat&&output.next.chat!==c.chatId;
    if(cross){
      if(!this.validateCrossGroup)throw Error('当前运行环境不支持跨群咨询');
      this.validateCrossGroup(output.next.chat,output.next.recipient);
      const route=s.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,root);
      if(route?.task!==task.id||task.owner!==c.owner)throw Error('跨群咨询缺少准确的原任务关联');
      // Re-observing this completed turn must retain the same remote request and
      // UUID. Only explicit new input can create another consultation.
      const key='cross:request:'+c.appId+':'+c.chatId+':'+input.event.id;
      if(s.one('SELECT value FROM meta WHERE key=?',key))return;
      const exchange={id:randomUUID(),peer:output.next.recipient,deadline:Date.now()+EXCHANGE_TTL_MS};
      s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',c.appId,c.chatId,root,exchange.id,exchange.peer,'open',null,null,0,exchange.deadline,hash(output.next.body));
      const message=randomUUID(),envelope={exchange:exchange.id,message,inReplyTo:null,to:exchange.peer,kind:'request',expectsReply:true,turn:1,deadline:exchange.deadline};
      const body=`<at user_id="${exchange.peer}">协作对象</at>\n${output.next.body}\n（请在本话题给出实质结论；状态更新无需礼貌确认。）${marker}${JSON.stringify(envelope)}`;
      const out=s.send(output.next.chat,null,body);
      s.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote_chat) VALUES(?,?,?,?,?,?,?,?)',c.appId,out,c.chatId,root,exchange.id,exchange.peer,'cross-group',output.next.chat);
      s.run('UPDATE exchanges SET last_sent=?,turn=1 WHERE app=? AND chat=? AND id=?',message,c.appId,c.chatId,exchange.id);
      s.run('INSERT INTO meta VALUES(?,?)',key,out);
      return out;
    }
    let ex=input.exchange?s.one('SELECT * FROM exchanges WHERE app=? AND chat=? AND id=?',c.appId,c.chatId,input.exchange):null;
    if(ex?.state==='closed')return;
    const sendWire=(body,peer,exchange,kind,expectsReply,channel)=>{
      const message=randomUUID(),turn=exchange.turn+1;
      if(expectsReply&&(turn>=(c.exchangeBudget||8)||exchange.deadline<=Date.now())){
        s.run("UPDATE exchanges SET state='closed' WHERE app=? AND chat=? AND id=?",c.appId,c.chatId,exchange.id);
        s.send(c.chatId,root,'本次 Agent 往返已达到限制，自动交流已停止。');
        this.stopAncestors(c.chatId,root,exchange.id);
        return;
      }
      const envelope={exchange:exchange.id,message,inReplyTo:exchange.last_received,to:peer,kind,expectsReply,turn,deadline:exchange.deadline};
      channel=channel||s.one('SELECT delivery FROM conversation_deliveries WHERE app=? AND exchange_id=? ORDER BY rowid DESC LIMIT 1',c.appId,exchange.id)?.delivery||'topic';
      const text=channel==='private'?`${body}\n（请引用本条消息回复，以便准确带回原协作话题。）${marker}${JSON.stringify(envelope)}`:`<at user_id="${peer}">协作对象</at>\n${body}\n（非协议参与者请引用本条消息，一次性给出最终文字答复，不发过程确认。）${marker}${JSON.stringify(envelope)}`;
      const out=channel==='private'?s.sendDirect(peer,text):s.send(c.chatId,root,text);
      s.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery) VALUES(?,?,?,?,?,?,?)',c.appId,out,c.chatId,root,exchange.id,peer,channel);
      s.run('UPDATE exchanges SET last_sent=?,turn=?,state=?,hash=? WHERE app=? AND chat=? AND id=?',message,turn,expectsReply?'open':'closed',hash(body),c.appId,c.chatId,exchange.id);
    };
    if(output.next){
      const parent=ex;let fresh=false;
      if(!ex||ex.peer!==output.next.recipient){
        fresh=true;ex={id:randomUUID(),peer:output.next.recipient,turn:parent?.turn||0,last_received:null,deadline:parent?.deadline||Date.now()+EXCHANGE_TTL_MS};
        s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',c.appId,c.chatId,root,ex.id,ex.peer,'open',null,null,ex.turn,ex.deadline,null);
        if(parent)s.run('INSERT INTO exchange_parents VALUES(?,?,?,?)',c.appId,c.chatId,ex.id,parent.id);
      }
      sendWire(output.next.body,ex.peer,ex,fresh?'request':'reply',true,output.next.channel);
    }else if(ex){
      sendWire(output.reply||'本次结束，无需回复。',ex.peer,ex,'close',false);
      const link=s.one('SELECT parent FROM exchange_parents WHERE app=? AND chat=? AND child=?',c.appId,c.chatId,ex.id);
      const parent=link?s.one('SELECT * FROM exchanges WHERE app=? AND chat=? AND id=?',c.appId,c.chatId,link.parent):null;
      if(parent?.state==='open'){
        s.run('UPDATE exchanges SET turn=MAX(turn,?) WHERE app=? AND chat=? AND id=?',ex.turn+1,c.appId,c.chatId,parent.id);
        s.queue(task.id,'conversation',{event:{app:c.appId,chat:c.chatId,id:'continuation:'+ex.id,sender:c.botId,senderType:'local',source:'coordinator-child-completed',text:'子讨论已完成。请继续等待此结果的上游请求，给出实质结果，不要重复询问已结束的对象。子讨论结果：'+output.reply},replyRoot:root,exchange:parent.id,terminal:true});
      }
    }
    else if(output.reply.trim()){
      const out=this.sendBotReply(task,input,output.reply.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]'),result.presentation);
      if(job&&out)s.run('UPDATE outbox SET reaction_job=?,reaction_deadline=? WHERE id=?',job,Date.now()+8000,out);
      return out;
    }
  }
  delivered(out,remote,remoteChat=null){
    const contact=this.s.one('SELECT * FROM conversation_deliveries WHERE app=? AND outbox=?',this.c.appId,out.id);
    if(contact){
      if(['cross-group','registered'].includes(contact.delivery)){
        this.s.run('UPDATE conversation_deliveries SET remote=?,target_root=COALESCE(target_root,?) WHERE outbox=?',remote,remote,out.id);
        return;
      }
      this.s.run('UPDATE conversation_deliveries SET remote=?,remote_chat=? WHERE outbox=?',remote,remoteChat,out.id);
      if(contact.delivery==='private'&&remoteChat)this.s.run('INSERT OR IGNORE INTO meta VALUES(?,?)','sync:dm:'+remoteChat,String(Math.floor(Date.now()/1000)));
      this.record({app:this.c.appId,chat:contact.chat,id:remote,sender:this.c.botId,senderType:'app'},contact.root,decode(out.body).body);
      return;
    }
    const local=this.s.one('SELECT * FROM local_topics WHERE app=? AND outbox=?',this.c.appId,out.id);
    if(local&&!local.root){
      this.s.run('UPDATE local_topics SET root=? WHERE app=? AND outbox=?',remote,this.c.appId,out.id);
      this.s.run('INSERT INTO conversations VALUES(?,?,?,?)',this.c.appId,out.chat,remote,local.task);
      this.s.run('INSERT INTO task_threads VALUES(?,?,?,?)',this.c.appId,out.chat,remote,local.task);
      const job=this.queueLocal(local.task,remote,'local:start:'+local.request_id,local.request);
      const derived=this.s.one('SELECT value FROM meta WHERE key=?','derived:'+local.task);
      if(derived)this.s.run('INSERT OR IGNORE INTO job_reactions(job,message) VALUES(?,?)',job,JSON.parse(derived.value).message);
      this.record({app:this.c.appId,chat:out.chat,id:remote,sender:this.c.botId,senderType:'app'},remote,out.body);
      return;
    }
    const route=this.s.one('SELECT * FROM conversations WHERE app=? AND chat=? AND root=?',this.c.appId,out.chat,out.root);
    if(route)this.record({app:this.c.appId,chat:out.chat,id:remote,sender:this.c.botId,senderType:'app'},out.root,decode(out.body).body);
  }
}
