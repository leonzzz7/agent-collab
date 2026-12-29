import {createHash} from 'node:crypto';
import {projectVisibleMessage} from './awareness-input.mjs';
import {TaskIsolation} from './task-isolation.mjs';
import {ownerInstruction} from './store.mjs';

// A semantic association is not a platform reply, a collaboration result or
// an execution grant. Persist identifiers and digests only: public bodies are
// re-read just before an isolated observation turn, never copied to job input.
const messageId=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const identity=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const scalar=x=>Number.isSafeInteger(x)&&x>0;
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const ageMs=30*60*1000;

export function ensureGroupObservations(store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS group_observations(
    app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,task TEXT NOT NULL REFERENCES tasks(id),
    root TEXT NOT NULL,sender TEXT NOT NULL,sender_type TEXT NOT NULL,created INTEGER NOT NULL,
    subject_hash TEXT NOT NULL,event_hash TEXT NOT NULL,evidence TEXT NOT NULL,classification TEXT NOT NULL,
    job TEXT NOT NULL REFERENCES jobs(id),state TEXT NOT NULL DEFAULT 'queued',updated INTEGER NOT NULL,
    PRIMARY KEY(app,chat,message),UNIQUE(job));`);
  store.db.exec(`CREATE TABLE IF NOT EXISTS group_observation_consumptions(
    app TEXT NOT NULL,chat TEXT NOT NULL,observation_job TEXT NOT NULL REFERENCES jobs(id),
    task TEXT NOT NULL REFERENCES tasks(id),root TEXT NOT NULL,continuation_job TEXT NOT NULL REFERENCES jobs(id),
    created INTEGER NOT NULL,PRIMARY KEY(app,chat,observation_job),UNIQUE(app,chat,continuation_job));`);
}

function scope(config){
  if(!config||config.chatType==='p2p'||!/^cli_[\w-]+$/.test(config.appId||'')
    ||!/^oc_[\w-]+$/.test(config.chatId||'')||!identity(config.owner)||!identity(config.botId)
    ||typeof config.project!=='string')throw Error('群观察缺少可信本机绑定');
}

function eligibleTask(store,config,taskId,{allowDone=false}={}){
  const task=store.task(taskId);
  if(task.owner!==config.owner||task.project!==config.project||task.runtime!==config.runtime)
    throw Error('观察任务的本人、项目或运行时不匹配');
  if(task.state!=='ready'&&!(allowDone&&task.state==='done'))throw Error('观察任务当前不能自动续接');
  // An observation may not jump ahead of the initial owner turn or invent a
  // new session. The session is uniquely bound by Store's runtime index.
  if(task.runtime!=='codex'||typeof task.session!=='string'||!task.session.trim()||task.session.length>200)
    throw Error('观察任务缺少已绑定的原会话');
  const isolation=new TaskIsolation(store,config),subject=isolation.subject(task);
  if(!subject)throw Error('观察任务对象尚不明确');
  const choices=isolation.directory().filter(row=>row.subject===subject);
  if(choices.length!==1||choices[0].id!==task.id)throw Error('观察任务对象存在多个候选');
  const roots=store.all('SELECT root FROM conversations WHERE app=? AND chat=? AND task=?',config.appId,config.chatId,task.id)
    .map(row=>row.root).filter(messageId);
  if(!roots.length)throw Error('观察任务缺少同群原话题');
  return {task,subject,isolation,roots};
}

function project(raw,config){
  const row=projectVisibleMessage(raw,{app:config.appId,chat:config.chatId,botId:config.botId});
  if(config.since&&row.created<config.since)throw Error('群观察早于本群启用时间');
  if(!row.text.trim())throw Error('群观察缺少可见正文');
  const version={message:row.id,created:row.created,sender:row.sender,type:row.senderType,
    updated:raw.update_time==null?null:String(raw.update_time),edited:raw.updated===true,
    root:row.root,parent:row.parent,text:row.text,partial:row.partial};
  return {...version,hash:digest(version)};
}

// Only the triggering message has a replay window. Historical evidence is
// usable after that window, but every caller must also verify the task/root
// binding and compare its platform fingerprint before using it.
async function read(transport,config,id,{fresh=true}={}){
  if(!transport||typeof transport.getMessage!=='function')throw Error('缺少可信平台消息读取入口');
  const raw=await transport.getMessage(id);
  if(raw?.message_id!==id)throw Error('群观察读取的消息 ID 不匹配');
  const row=project(raw,config),now=Date.now();
  if((fresh&&row.created<now-ageMs)||row.created>now+30000)throw Error('群观察证据超出有效时间');
  return row;
}

function linked(store,config,task,roots,row){
  if(roots.includes(row.message)||roots.includes(row.root)||roots.includes(row.parent))return true;
  // A platform receipt identifies an actual sent message in this task, never
  // an inferred source. The receipt and outbox target must agree.
  return roots.some(root=>!!store.one(`SELECT o.id FROM outbox o JOIN conversations c
    ON c.app=? AND c.chat=o.chat AND c.root=o.root
    WHERE c.chat=? AND c.task=? AND c.root=? AND o.state='sent' AND o.remote=?`,
    config.appId,config.chatId,task.id,root,row.message));
}

function sourceEvent(event,config){
  if(!event||event.app!==config.appId||event.chat!==config.chatId||event.chatType!=='group'
    ||!messageId(event.id)||!identity(event.sender)||!['user','app'].includes(event.senderType)
    ||event.sender===config.botId||event.privateReply||event.sourceChat||event.sourceChatType
    ||!['platform-event','platform-history'].includes(event.source)||!scalar(event.created))
    throw Error('群观察事件来源不可核验');
  const now=Date.now();
  if(event.created<now-ageMs||event.created>now+30000||(config.since&&event.created<config.since))
    throw Error('群观察消息不在有效时间内');
}

/** Admit one platform-verified inferred observation; does not send or execute. */
export async function admitObservation({store,config,transport,taskId,event,evidence,classificationId}){
  scope(config);sourceEvent(event,config);ensureGroupObservations(store);
  if(typeof classificationId!=='string'||!classificationId.trim()||classificationId.length>100)
    throw Error('群观察缺少分类回执');
  if(!Array.isArray(evidence)||!evidence.length||evidence.length>4||!evidence.every(messageId)
    ||new Set(evidence).size!==evidence.length||evidence.includes(event.id))throw Error('群观察证据列表无效');
  let current=eligibleTask(store,config,taskId,{allowDone:true});
  const message=await read(transport,config,event.id);
  if(message.sender!==event.sender||message.type!==event.senderType||message.created!==event.created)
    throw Error('群观察事件与平台消息不一致');
  const sources=[];for(const id of evidence)sources.push(await read(transport,config,id,{fresh:false}));
  if(current.roots.filter(root=>sources.every(row=>linked(store,config,current.task,[root],row))).length!==1)
    throw Error('群观察证据不能唯一关联原任务话题');
  if([message,...sources].some(row=>current.isolation.conflict(current.task,row.text)))throw Error('群观察对象与原任务不一致');
  return atomic(store,()=>{
    const old=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND message=?',config.appId,config.chatId,event.id);
    if(old){
      if(old.task!==taskId||old.sender!==event.sender||old.event_hash!==message.hash)throw Error('群观察已绑定其他任务或消息版本');
      return {duplicate:true,task:old.task,job:old.job,state:old.state};
    }
    current=eligibleTask(store,config,taskId,{allowDone:true});
    const roots=current.roots.filter(root=>sources.every(row=>linked(store,config,current.task,[root],row)));
    if(roots.length!==1)throw Error('群观察无法唯一确定原任务话题');
    const [root]=roots;
    const job=store.queue(taskId,'group-observation',{observation:true,referenceOnly:true,observationMessage:event.id});
    const refs=sources.map(row=>({message:row.message,hash:row.hash}));
    store.run('INSERT INTO group_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      config.appId,config.chatId,event.id,taskId,root,event.sender,event.senderType,event.created,
      digest([current.subject,current.task.session]),message.hash,JSON.stringify(refs),classificationId,job,'queued',Date.now());
    return {queued:true,task:taskId,job};
  });
}

/** Re-read before the read-only turn. No cached chat body is trusted. */
export async function loadObservation({store,config,transport,jobId}){
  scope(config);ensureGroupObservations(store);
  const record=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,jobId);
  const job=store.one('SELECT * FROM jobs WHERE id=?',jobId);
  if(!record||!job||job.kind!=='group-observation'||job.task!==record.task||record.state!=='queued'
    ||!['pending','running'].includes(job.state))throw Error('群观察任务或状态不匹配');
  let input;try{input=JSON.parse(job.input);}catch{throw Error('群观察任务输入无效');}
  if(input.observation!==true||input.referenceOnly!==true||input.observationMessage!==record.message
    ||input.event||input.consultationResult||input.continuationOf)throw Error('群观察任务输入不可信');
  const current=eligibleTask(store,config,record.task,{allowDone:true});
  if(!current.roots.includes(record.root)||digest([current.subject,current.task.session])!==record.subject_hash)throw Error('群观察原任务对象、会话或话题已变化');
  const message=await read(transport,config,record.message);
  const refs=JSON.parse(record.evidence),sources=[];
  if(!Array.isArray(refs)||!refs.length||refs.length>4)throw Error('群观察证据记录无效');
  for(const ref of refs){if(!messageId(ref.message)||!/^[a-f0-9]{64}$/.test(ref.hash||''))throw Error('群观察证据记录无效');sources.push(await read(transport,config,ref.message,{fresh:false}));}
  if(message.hash!==record.event_hash||sources.some((row,index)=>row.hash!==refs[index].hash))throw Error('群观察来源消息已变化，请重新判断');
  if(!sources.every(row=>linked(store,config,current.task,[record.root],row))
    ||[message,...sources].some(row=>current.isolation.conflict(current.task,row.text)))throw Error('群观察对象或来源关联已变化');
  const again=eligibleTask(store,config,record.task,{allowDone:true});
  if(digest([again.subject,again.task.session])!==record.subject_hash||!again.roots.includes(record.root))throw Error('群观察原任务状态已变化');
  const live=store.one('SELECT state,event_hash,evidence FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,jobId);
  const liveJob=store.one('SELECT state FROM jobs WHERE id=?',jobId);
  if(live?.state!=='queued'||live.event_hash!==record.event_hash||live.evidence!==record.evidence
    ||!['pending','running'].includes(liveJob?.state))throw Error('群观察在回读期间已取消或变化');
  return {task:again.task,root:record.root,groupObservation:{message:message.message,sender:'P1',
    text:message.text,created:message.created,partial:message.partial,association:'inferred',
    evidence:sources.map(row=>({message:row.message,text:row.text,created:row.created,partial:row.partial}))}};
}

/** The caller must use an isolated read-only turn and never forward its text. */
export function completeObservation({store,config,jobId,output}){
  scope(config);ensureGroupObservations(store);
  if(!output||output.reply!==''||output.next!==null||output.progress!==null||output.collaborationResults!==null
    ||(output.ownerReport!==null&&(!output.ownerReport||!['progress','unblocked','decision','sensitive'].includes(output.ownerReport.reason))))
    throw Error('群观察只读结果超出已批准范围');
  return atomic(store,()=>{
    const row=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,jobId);
    const job=store.one('SELECT * FROM jobs WHERE id=?',jobId);
    if(!row||!job||job.kind!=='group-observation'||job.task!==row.task||job.state!=='running'||row.state!=='queued')
      throw Error('群观察任务状态已变化');
    eligibleTask(store,config,row.task,{allowDone:true});
    store.run("UPDATE group_observations SET state='evaluated',updated=? WHERE job=?",Date.now(),jobId);
    store.run("UPDATE jobs SET state='done',error=NULL WHERE id=?",jobId);
    // Only the indication is returned; untrusted task-session prose is not
    // stored or forwarded to the group by this module.
    return {task:row.task,root:row.root,ownerReason:output.ownerReport?.reason||null};
  });
}

export function cancelObservation({store,config,message}){
  scope(config);ensureGroupObservations(store);
  if(!messageId(message))throw Error('群观察消息 ID 无效');
  return atomic(store,()=>{
    const row=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND message=?',config.appId,config.chatId,message);
    if(!row||row.state==='cancelled')return false;
    if(row.state!=='queued')throw Error('已评估的群观察不能自动撤销');
    store.run("UPDATE group_observations SET state='cancelled',updated=? WHERE app=? AND chat=? AND message=?",Date.now(),config.appId,config.chatId,message);
    store.run("UPDATE jobs SET state='cancelled',error='群观察已撤回或取消' WHERE id=? AND state='pending'",row.job);
    return true;
  });
}

function observationError(code,message){return Object.assign(Error(message),{code});}

/**
 * Obtain exactly one still-valid evaluated observation for an already
 * authorized continuation. Only public platform data crosses this boundary;
 * the semantic association remains inferred and never changes task roots.
 * Callers bind the returned job ID to their continuation before executing.
 */
export async function loadEvaluatedObservation({store,config,transport,taskId,root,observationJob}={}){
  try{scope(config);}catch{throw observationError('OBSERVATION_BINDING','群观察任务绑定不可核验');}
  ensureGroupObservations(store);
  if(!messageId(root)||typeof taskId!=='string'||!/^T-[\w-]+$/.test(taskId)
    ||(observationJob!==undefined&&(typeof observationJob!=='string'||!observationJob||observationJob.length>200)))
    throw observationError('OBSERVATION_BINDING','群观察来源或原任务无效');
  const query=`SELECT o.* FROM group_observations o JOIN jobs j ON j.id=o.job AND j.task=o.task
    WHERE o.app=? AND o.chat=? AND o.task=? AND o.root=? AND o.state='evaluated'
      AND j.kind='group-observation' AND j.state='done'
      AND NOT EXISTS(SELECT 1 FROM group_observation_consumptions c
        WHERE c.app=o.app AND c.chat=o.chat AND c.observation_job=o.job)`;
  const record=observationJob===undefined
    ?store.one(query+' ORDER BY o.created,o.rowid LIMIT 1',config.appId,config.chatId,taskId,root)
    :store.one(query+' AND o.job=? LIMIT 1',config.appId,config.chatId,taskId,root,observationJob);
  if(!record){
    if(observationJob!==undefined)throw observationError('OBSERVATION_STALE','已绑定的群观察不存在、已消费或不可用');
    return null;
  }
  if(store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+taskId))
    throw observationError('OBSERVATION_HELD','群观察仍有未解决的待决事项');
  let current;try{current=eligibleTask(store,config,taskId);}catch{
    throw observationError('OBSERVATION_BINDING','群观察原任务对象、会话或状态不可核验');
  }
  if(!current.roots.includes(root))throw observationError('OBSERVATION_BINDING','群观察不属于此任务话题');
  if(digest([current.subject,current.task.session])!==record.subject_hash)
    throw observationError('OBSERVATION_BINDING','群观察原任务对象或会话已变化');
  let refs;try{refs=JSON.parse(record.evidence);}catch{throw observationError('OBSERVATION_STALE','群观察证据记录损坏');}
  if(!Array.isArray(refs)||!refs.length||refs.length>4||!refs.every(ref=>messageId(ref.message)&&/^[a-f0-9]{64}$/.test(ref.hash||'')))
    throw observationError('OBSERVATION_STALE','群观察证据记录无效');
  const safeRead=async (id,options)=>{
    try{return await read(transport,config,id,options);}
    catch(error){
      if(error?.code==='MESSAGE_DELETED'||/超出有效时间|早于本群启用|缺少可见正文|消息 ID 不匹配|身份或范围不可核验/.test(error?.message||''))
        throw observationError('OBSERVATION_STALE','群观察来源已撤回、过期或失效');
      throw observationError('OBSERVATION_UNAVAILABLE','群观察来源暂时不可读取');
    }
  };
  const message=await safeRead(record.message),sources=[];
  for(const ref of refs)sources.push(await safeRead(ref.message,{fresh:false}));
  if(message.hash!==record.event_hash||sources.some((row,index)=>row.hash!==refs[index].hash))
    throw observationError('OBSERVATION_STALE','群观察来源消息已变化');
  if(message.partial||sources.some(row=>row.partial))throw observationError('OBSERVATION_UNAVAILABLE','群观察来源内容不完整');
  if(!sources.every(row=>linked(store,config,current.task,[root],row))
    ||[message,...sources].some(row=>current.isolation.conflict(current.task,row.text)))
    throw observationError('OBSERVATION_BINDING','群观察对象或来源关联已变化');
  let again;try{again=eligibleTask(store,config,taskId);}catch{
    throw observationError('OBSERVATION_BINDING','群观察原任务状态已变化');
  }
  const live=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,record.job);
  if(!again.roots.includes(root)||digest([again.subject,again.task.session])!==record.subject_hash
    ||!live||live.state!=='evaluated'||live.task!==taskId||live.root!==root||live.event_hash!==record.event_hash||live.evidence!==record.evidence
    ||store.one('SELECT 1 FROM group_observation_consumptions WHERE app=? AND chat=? AND observation_job=?',config.appId,config.chatId,record.job)
    ||store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+taskId))
    throw observationError('OBSERVATION_BINDING','群观察或原任务在读取期间发生变化');
  return {job:record.job,groupObservation:{message:message.message,sender:'P1',text:message.text,created:message.created,
    partial:message.partial,association:'inferred',evidence:sources.map(row=>({message:row.message,text:row.text,created:row.created,partial:row.partial}))}};
}

/** Only a successful continuation may consume its own previously bound fact. */
export function consumeEvaluatedObservation({store,config,taskId,observationJob,continuationJob}={}){
  if(!store?.db?.isTransaction)throw Error('群观察消费必须与续阶段成功结果在同一事务中提交');
  try{scope(config);}catch{throw observationError('OBSERVATION_BINDING','群观察任务绑定不可核验');}
  ensureGroupObservations(store);
  if(typeof observationJob!=='string'||!observationJob||typeof continuationJob!=='string'||!continuationJob)
    throw observationError('OBSERVATION_BINDING','群观察消费缺少作业绑定');
  const record=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,observationJob);
  const job=store.one('SELECT * FROM jobs WHERE id=?',continuationJob);
  let input;try{input=JSON.parse(job?.input||'');}catch{throw observationError('OBSERVATION_BINDING','续阶段输入无效');}
  const current=eligibleTask(store,config,taskId);
  if(!record||record.task!==taskId||record.state!=='evaluated'||!job||job.task!==taskId||job.kind!=='conversation'||job.state!=='running'
    ||!input.continuationOf||input.observationJob!==observationJob||input.replyRoot!==record.root
    ||!ownerInstruction(input,config.owner)||current.task.owner!==config.owner||!current.roots.includes(record.root)
    ||digest([current.subject,current.task.session])!==record.subject_hash
    ||store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+taskId))
    throw observationError('OBSERVATION_BINDING','群观察与原续阶段不匹配');
  const prior=store.one('SELECT * FROM group_observation_consumptions WHERE app=? AND chat=? AND observation_job=?',config.appId,config.chatId,observationJob);
  if(prior){
    if(prior.task===taskId&&prior.continuation_job===continuationJob)return {consumed:true,duplicate:true};
    throw observationError('OBSERVATION_STALE','群观察已被其他阶段消费');
  }
  if(store.one('SELECT observation_job FROM group_observation_consumptions WHERE app=? AND chat=? AND continuation_job=?',config.appId,config.chatId,continuationJob))
    throw observationError('OBSERVATION_BINDING','续阶段已绑定另一条群观察');
  store.run('INSERT INTO group_observation_consumptions VALUES(?,?,?,?,?,?,?)',config.appId,config.chatId,observationJob,taskId,record.root,continuationJob,Date.now());
  return {consumed:true};
}
