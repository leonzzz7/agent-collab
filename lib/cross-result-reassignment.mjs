import {createHash} from 'node:crypto';
import {normalizeSubject} from './task-subject.mjs';
import {TaskIsolation} from './task-isolation.mjs';

const message=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const chat=x=>typeof x==='string'&&/^oc_[\w-]+$/.test(x);
const identity=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const taskId=x=>typeof x==='string'&&/^T-[\w-]+$/.test(x);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const normalizedBody=x=>digest(x.trim().replace(/\s+/g,' '));
export const reassignmentBodyHash=x=>digest(x);
export const reassignmentEventHash=x=>digest([x.app,x.source_chat,x.source_message,x.source_root,x.source_parent,x.source_created,x.sender,x.sender_type]);
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);

// A local-owner decision records provenance; it never becomes a platform
// reply, a participant's authorization or a new execution grant.
export function ensureCrossResultReassignments(store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS cross_result_reassignments(
    app TEXT NOT NULL,source_chat TEXT NOT NULL,source_message TEXT NOT NULL,source_root TEXT NOT NULL,
    source_parent TEXT,source_created INTEGER NOT NULL,sender TEXT NOT NULL,sender_type TEXT NOT NULL,
    from_task TEXT NOT NULL,target_task TEXT NOT NULL,target_session TEXT NOT NULL,target_root TEXT NOT NULL,target_outbox TEXT NOT NULL,
    target_exchange TEXT NOT NULL,target_remote_root TEXT NOT NULL,owner TEXT NOT NULL,auth_kind TEXT NOT NULL,
    auth_ref TEXT NOT NULL,event_hash TEXT NOT NULL,body_hash TEXT NOT NULL,target_hash TEXT NOT NULL,
    partial INTEGER NOT NULL,job TEXT UNIQUE,created INTEGER NOT NULL,PRIMARY KEY(app,source_chat,source_message));`);
}

function targetDelivery(store,config,task,targetRoot,outbox,sender,at){
  const row=store.one(`SELECT d.*,x.state AS exchange_state,x.deadline,o.state AS outbox_state,o.remote AS sent_remote
    FROM conversation_deliveries d JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id AND x.root=d.root AND x.peer=d.peer
    JOIN outbox o ON o.id=d.outbox AND o.chat=d.remote_chat JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
    WHERE d.app=? AND d.chat=? AND d.root=? AND v.task=? AND d.outbox=?`,
    config.appId,config.chatId,targetRoot,task.id,outbox);
  if(!row||!['cross-group','registered'].includes(row.delivery)||row.outbox_state!=='sent'
    ||!message(row.remote)||row.sent_remote!==row.remote||!chat(row.remote_chat)||!message(row.target_root)
    ||!['open','awaiting_final'].includes(row.exchange_state)||!Number.isFinite(row.deadline)||row.deadline<=at)return null;
  const participant=row.delivery==='cross-group'?row.peer===sender:
    !!store.one('SELECT 1 FROM conversation_participants WHERE outbox=? AND peer=?',outbox,sender);
  return participant?row:null;
}

function scope(config,task){
  return !!config&&/^cli_[\w-]+$/.test(config.appId||'')&&chat(config.chatId)&&identity(config.owner)
    &&task&&task.owner===config.owner&&task.project===config.project&&task.runtime===config.runtime&&task.runtime==='codex'
    &&typeof task.session==='string'&&task.session.trim().length>0&&task.session.length<=200
    &&['ready','waiting','done'].includes(task.state);
}

function taskSubject(store,config,task){
  const isolation=new TaskIsolation(store,config);
  return {isolation,subject:isolation.subject(task)};
}

function sourceTaskMatches(store,config,q){
  const source=store.one('SELECT * FROM tasks WHERE id=?',q.task);
  if(!source||source.owner!==config.owner||source.project!==config.project||source.runtime!==config.runtime)return false;
  return taskSubject(store,config,source).subject===normalizeSubject(q.expected);
}

/** Verify persisted bindings only; the caller must separately re-read Feishu. */
export function verifyReassignedLink(store,config,task,input){
  try{
    if(!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='cross_result_reassignments'"))return false;
    const e=input?.event,r=input?.consultationResult;
    if(!scope(config,task)||!e||!r||input.notice||input.exchange||!input.terminal||!message(e.id)
      ||e.app!==config.appId||e.chat!==config.chatId||e.root!==input.replyRoot||e.parent!==null||e.mentioned!==false||e.sender!==r.sender
      ||!['user','app'].includes(e.senderType)||e.source!=='cross-group-result'||e.sourceChat!==r.chat
      ||e.sourceChatType!=='group'||r.message!==e.id||r.text!==e.text||!message(input.replyRoot))return false;
    const row=store.one('SELECT * FROM cross_result_reassignments WHERE app=? AND source_chat=? AND source_message=?',config.appId,r.chat,e.id);
    if(!row||row.target_task!==task.id||row.target_session!==task.session||row.target_root!==input.replyRoot||row.source_root!==r.root
      ||row.target_exchange!==r.exchange||row.sender!==e.sender||row.sender_type!==e.senderType||row.source_created!==e.created
      ||row.owner!==config.owner||row.auth_kind!=='local-owner'||!row.auth_ref||row.partial!==Number(r.partial===true)
      ||row.body_hash!==reassignmentBodyHash(r.text)||row.event_hash!==reassignmentEventHash(row)
      ||!/^[a-f0-9]{64}$/.test(row.target_hash||'')||row.from_task===row.target_task)return false;
    const q=store.one('SELECT * FROM task_result_quarantine WHERE app=? AND chat=? AND task=? AND message=?',
      config.appId,config.chatId,row.from_task,row.source_message);
    if(!q||q.reason!=='object-mismatch'||!sourceTaskMatches(store,config,q)||q.source_chat!==row.source_chat||q.source_root!==row.source_root
      ||q.sender!==row.sender||q.body!==r.text||q.partial!==row.partial)return false;
    const current=store.task(task.id),bound=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',config.appId,config.chatId,row.target_root);
    if(!scope(config,current)||current.session!==row.target_session||bound?.task!==task.id)return false;
    const {subject}=taskSubject(store,config,current);
    if(!subject||subject!==normalizeSubject(q.declared)||subject===normalizeSubject(q.expected))return false;
    const delivery=targetDelivery(store,config,current,row.target_root,row.target_outbox,row.sender,row.created);
    if(!delivery||delivery.exchange_id!==row.target_exchange||delivery.remote_chat!==row.source_chat
      ||delivery.target_root!==row.target_remote_root)return false;
    const recorded=store.one('SELECT root,sender,sender_type,body FROM conversation_messages WHERE app=? AND chat=? AND id=?',config.appId,config.chatId,e.id);
    return !!recorded&&recorded.root===row.target_root&&recorded.sender===row.sender
      &&recorded.sender_type===row.sender_type&&recorded.body===r.text;
  }catch{return false;}
}

export function isVerifiedReassignedMessage(store,config,task,id){
  if(!message(id)||!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='cross_result_reassignments'"))return false;
  const row=store.one('SELECT job FROM cross_result_reassignments WHERE app=? AND source_message=? AND target_task=?',config.appId,id,task.id);
  if(!row?.job)return false;
  const job=store.one('SELECT task,input FROM jobs WHERE id=?',row.job);
  if(!job||job.task!==task.id)return false;
  try{return verifyReassignedLink(store,config,task,JSON.parse(job.input));}catch{return false;}
}

/** Register one platform-verified, explicitly owner-authorized result. */
export function queueReassignedCrossResult(group,{message:sourceMessage,targetTask,targetOutbox,event,conclusion,targetHash,candidateTimes,authorization,now=Date.now()}={}){
  const {store,service}=group||{},config=service?.config;
  if(!store||!service?.enabled||!service.obligations||!service.conversations||!config
    ||!message(sourceMessage)||!taskId(targetTask)||typeof targetOutbox!=='string'||!targetOutbox
    ||!Number.isSafeInteger(now)||!/^[a-f0-9]{64}$/.test(targetHash||'')
    ||authorization?.kind!=='local-owner'||authorization.owner!==config.owner
    ||typeof authorization.requestId!=='string'||!/^[-\w.:]{1,100}$/.test(authorization.requestId))
    throw Error('转交缺少本机本人明确授权或可信绑定');
  ensureCrossResultReassignments(store);
  return atomic(store,()=>{
    const q=store.one('SELECT * FROM task_result_quarantine WHERE app=? AND chat=? AND message=?',config.appId,config.chatId,sourceMessage);
    if(!q||q.reason!=='object-mismatch'||!sourceTaskMatches(store,config,q)||!message(q.source_root)||!chat(q.source_chat)||!identity(q.sender)
      ||!event||event.app!==config.appId||event.chat!==q.source_chat||event.id!==sourceMessage
      ||event.root!==q.source_root||event.sender!==q.sender||event.chatType!=='group'
      ||!['user','app'].includes(event.senderType)||!Number.isSafeInteger(event.created)||event.created<=0
      ||event.created>now+30000||event.privateReply||event.sourceChat||event.sourceChatType
      ||!conclusion||typeof conclusion.text!=='string'||!conclusion.text.trim()||conclusion.text!==q.body
      ||conclusion.partial===true||q.partial!==0)throw Error('隔离消息的来源或正文不可核验');
    const entry={app:config.appId,source_chat:q.source_chat,source_message:sourceMessage,source_root:event.root,
      source_parent:event.parent||null,source_created:event.created,sender:event.sender,sender_type:event.senderType};
    if(entry.source_parent!==null&&!message(entry.source_parent))throw Error('消息父级不可核验');
    const prior=store.one('SELECT * FROM cross_result_reassignments WHERE app=? AND source_chat=? AND source_message=?',entry.app,entry.source_chat,entry.source_message);
    if(prior){
      if(prior.target_task!==targetTask||prior.target_outbox!==targetOutbox||prior.owner!==config.owner
        ||prior.event_hash!==reassignmentEventHash(entry)||prior.body_hash!==reassignmentBodyHash(conclusion.text)
        ||prior.target_hash!==targetHash)throw Error('该消息已绑定其他转交或版本');
      return {queued:true,duplicate:true,task:prior.target_task,job:prior.job};
    }
    const task=store.task(targetTask),selected=store.one('SELECT root FROM conversation_deliveries WHERE app=? AND chat=? AND outbox=?',config.appId,config.chatId,targetOutbox);
    const route=selected&&store.one('SELECT root FROM conversations WHERE app=? AND chat=? AND root=? AND task=?',config.appId,config.chatId,selected.root,targetTask);
    if(!scope(config,task)||!route||!message(route.root)||q.task===targetTask)throw Error('目标任务不可接收转交');
    const {isolation,subject}=taskSubject(store,config,task),declared=normalizeSubject(q.declared);
    if(!subject||!declared||subject!==declared||subject===normalizeSubject(q.expected)
      ||isolation.conflict(task,conclusion.text))throw Error('隔离结果与目标任务对象不一致');
    const choices=isolation.directory().filter(row=>row.subject===subject&&row.owner===config.owner
      &&row.project===config.project&&row.runtime===config.runtime&&['ready','waiting','done'].includes(row.state));
    if(choices.length!==1||choices[0].id!==targetTask)throw Error('目标任务对象不唯一');
    const delivery=targetDelivery(store,config,task,route.root,targetOutbox,q.sender,now);
    if(!delivery||delivery.remote_chat!==q.source_chat)throw Error('目标咨询回执或参与者不匹配');
    const possible=store.all(`SELECT outbox FROM conversation_deliveries WHERE app=? AND chat=? AND root=?
      AND remote_chat=? AND delivery IN ('cross-group','registered')`,config.appId,config.chatId,route.root,q.source_chat)
      .filter(item=>targetDelivery(store,config,task,route.root,item.outbox,q.sender,now));
    let eligible=possible;
    if(candidateTimes!==undefined){
      if(!Array.isArray(candidateTimes)||candidateTimes.length!==possible.length
        ||new Set(candidateTimes.map(x=>x.outbox)).size!==possible.length
        ||candidateTimes.some(x=>!possible.some(p=>p.outbox===x.outbox)||!Number.isSafeInteger(x.created)||x.created<=0))
        throw Error('目标咨询时间不可核验');
      eligible=possible.filter(p=>candidateTimes.find(x=>x.outbox===p.outbox).created<=event.created);
    }
    if(eligible.length!==1||eligible[0].outbox!==targetOutbox)throw Error('目标咨询不唯一，不能猜测对应轮次');
    if(store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',config.appId,sourceMessage)
      ||store.one('SELECT id FROM messages WHERE app=? AND id=?',config.appId,sourceMessage)
      ||store.one('SELECT id FROM collaboration_obligations WHERE app=? AND source_chat=? AND source_message=?',config.appId,q.source_chat,sourceMessage))
      throw Error('该消息已有接收记录，不能重复转交');
    const existing=store.all(`SELECT body FROM collaboration_obligations WHERE app=? AND chat=? AND task=?
      AND source_sender=? AND state<>'cancelled'`,config.appId,config.chatId,targetTask,q.sender);
    if(existing.some(row=>typeof row.body==='string'&&normalizedBody(row.body)===normalizedBody(conclusion.text)))
      throw Error('目标任务已有相同协作结论，未重复转交');
    store.run(`INSERT INTO cross_result_reassignments(app,source_chat,source_message,source_root,source_parent,source_created,
      sender,sender_type,from_task,target_task,target_session,target_root,target_outbox,target_exchange,target_remote_root,owner,auth_kind,auth_ref,event_hash,body_hash,target_hash,partial,job,created)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,entry.app,entry.source_chat,entry.source_message,entry.source_root,entry.source_parent,entry.source_created,
      entry.sender,entry.sender_type,q.task,targetTask,task.session,route.root,targetOutbox,delivery.exchange_id,delivery.target_root,
      config.owner,authorization.kind,authorization.requestId,reassignmentEventHash(entry),reassignmentBodyHash(conclusion.text),targetHash,0,now);
    const synthetic={app:config.appId,chat:config.chatId,id:sourceMessage,root:route.root,parent:null,sender:event.sender,
      senderType:event.senderType,source:'cross-group-result',sourceChat:event.chat,sourceChatType:'group',mentioned:false,
      created:event.created,text:conclusion.text};
    const result={chat:event.chat,root:event.root,message:sourceMessage,sender:event.sender,text:conclusion.text,
      exchange:delivery.exchange_id,partial:false};
    const input={event:synthetic,replyRoot:route.root,exchange:null,terminal:true,notice:false,consultationResult:result};
    service.conversations.record(synthetic,route.root,conclusion.text);
    const job=store.queue(targetTask,'conversation',input);
    store.run('UPDATE cross_result_reassignments SET job=? WHERE app=? AND source_chat=? AND source_message=?',job,entry.app,entry.source_chat,entry.source_message);
    if(!verifyReassignedLink(store,config,task,input)||service.obligations.accept(task,input)!==sourceMessage)
      throw Error('转交来源或协作义务不能持久核验');
    return {queued:true,duplicate:false,task:targetTask,job};
  });
}
