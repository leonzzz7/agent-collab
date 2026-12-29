import {createHash} from 'node:crypto';
import {runConversation} from './codex-bridge.mjs';
import {loadObservation,completeObservation} from './group-observation.mjs';
import {projectVisibleMessage} from './awareness-input.mjs';
import {TaskIsolation} from './task-isolation.mjs';
import {addObservationHold,hasObservationHold} from './store.mjs';

const modelReasons=new Set(['progress','unblocked','decision','sensitive']);
const reasons=new Set([...modelReasons,'blocked','unapplied']);
const needsDecision=reason=>reason==='decision'||reason==='sensitive';
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const messageId=value=>typeof value==='string'&&/^om_[\w-]+$/.test(value);
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);

function ensureReports(store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS group_observation_reports(
    app TEXT NOT NULL,chat TEXT NOT NULL,job TEXT NOT NULL REFERENCES jobs(id),
    task TEXT NOT NULL REFERENCES tasks(id),root TEXT NOT NULL,message TEXT NOT NULL,
    owner TEXT NOT NULL,reason TEXT NOT NULL,state TEXT NOT NULL,outbox TEXT,hold_required INTEGER NOT NULL DEFAULT 0,
    source_state TEXT NOT NULL DEFAULT 'original',updated INTEGER NOT NULL,
    PRIMARY KEY(app,chat,job));`);
  const columns=store.all('PRAGMA table_info(group_observation_reports)').map(x=>x.name);
  if(!columns.includes('hold_required'))store.db.exec('ALTER TABLE group_observation_reports ADD COLUMN hold_required INTEGER NOT NULL DEFAULT 0');
  if(!columns.includes('source_state'))store.db.exec("ALTER TABLE group_observation_reports ADD COLUMN source_state TEXT NOT NULL DEFAULT 'original'");
}

function checkedResult(result,task){
  if(!result?.completed||result.session!==task.session||result.sourceSession!==task.session
    ||typeof result.evaluationThread!=='string'||!/^[a-zA-Z0-9_.:-]{1,200}$/.test(result.evaluationThread)
    ||result.evaluationThread===task.session||!Array.isArray(result.clientRequests)||result.clientRequests.length
    ||result.toolFree!==true||result.presentation!=null)
    throw Error('群观察只读执行回执不匹配');
  let output;try{output=JSON.parse(result.text.replace(/^```(?:json)?\s*|\s*```$/g,''));}
  catch{throw Error('群观察未返回有效结果');}
  if(!output||typeof output!=='object'||Array.isArray(output)
    ||Object.keys(output).sort().join(',')!=='collaborationResults,next,ownerReport,progress,reply'
    ||output.reply!==''||output.next!==null||output.progress!==null||output.collaborationResults!==null)
    throw Error('群观察只读结果超出已批准范围');
  if(output.ownerReport!==null){
    const report=output.ownerReport;
    if(!report||typeof report!=='object'||Array.isArray(report)
      ||Object.keys(report).sort().join(',')!=='nextStep,reason,remaining,result'||!modelReasons.has(report.reason)
      ||!['result','remaining','nextStep'].every(key=>typeof report[key]==='string'&&report[key].trim()&&report[key].length<=2000))
      throw Error('群观察本人回报格式无效');
  }
  return output;
}

function excerpt(text){
  if(typeof text!=='string')return '';
  return [...text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]')
    .replace(/<\/?at\b[^>]*>/gi,'[提及]')
    .replace(/https?:\/\/[^\s]+/gi,'[链接]')
    .replace(/((?:api[_-]?key|access[_-]?key|token|secret|password|passwd|凭据|密码)\s*[=:：]\s*)[^\s,;，；]+/gi,'$1[已省略]')
    .replace(/[@＠]/g,'＠').replace(/[<>`*_~\[\]()!#|]/g,' ').replace(/\s+/g,' ').trim()].slice(0,160).join('');
}

function reportBody(reason,message,text,{changed=false}={}){
  if(reason==='blocked')return `关联反馈暂未能核实，未继续相关阶段。\n\n来源消息：${message}\n\n建议：可稍后在原话题补充信息或重试。`;
  if(reason==='unapplied')return `${changed?'关联反馈的来源已变化，无法沿用原判断。':'还有一条已核验的协作反馈未进入最终执行阶段。'}\n\n来源消息：${message}\n\n建议：结合已完成的结果查看；如需后续处理，请在原话题说明。`;
  const observed=changed?'关联来源已被修改或撤回，原观察不能作为当前事实。':
    `我在群里看到一条可能与此任务有关的消息。\n\n**公开内容** ${excerpt(text)||'正文不可用'}${text.length>160?'…':''}`;
  const details={
    progress:'**剩余条件** 仍需结合原任务进度核对未完成事项。\n**建议** 查看来源消息和本话题的任务进度。',
    unblocked:'**剩余条件** 可能已解除的阻塞仍需结合任务进度核对。\n**建议** 查看来源消息，再按已有授权处理剩余步骤。',
    decision:'**剩余条件** 下一步需要你决定。\n**建议** 查看来源消息，在本话题说明处理方式。',
    sensitive:'**剩余条件** 可能涉及敏感操作。\n**建议** 查看来源消息，在本话题明确操作范围。',
  };
  return `${observed}\n\n来源消息：${message}\n\n${details[reason]}`;
}

// A final phase can consume one observation. Surface other evaluated facts
// without creating a fresh execution phase or repeating completed operations.
export function reportUnconsumedObservations({store,config,taskId,root}={}){
  if(!store.db.isTransaction)throw Error('未处理反馈通知必须与任务完成事务一起提交');
  ensureReports(store);
  const rows=store.all(`SELECT o.* FROM group_observations o
    WHERE o.app=? AND o.chat=? AND o.task=? AND o.root=? AND o.state='evaluated'
      AND NOT EXISTS(SELECT 1 FROM group_observation_consumptions c WHERE c.app=o.app AND c.chat=o.chat AND c.observation_job=o.job)
      AND NOT EXISTS(SELECT 1 FROM group_observation_reports r WHERE r.app=o.app AND r.chat=o.chat AND r.job=o.job)`,
    config.appId,config.chatId,taskId,root);
  for(const row of rows)store.run(`INSERT INTO group_observation_reports
    (app,chat,job,task,root,message,owner,reason,state,hold_required,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    config.appId,config.chatId,row.job,taskId,root,row.message,config.owner,'unapplied','pending',0,Date.now());
  return rows.length;
}

function queueReport(store,config,row,body,{sourceState='original'}={}){
  if(row.owner!==config.owner||row.app!==config.appId||row.chat!==config.chatId||!messageId(row.root)||!messageId(row.message)
    ||!reasons.has(row.reason)||store.task(row.task).owner!==config.owner)throw Error('群观察通知绑定已变化');
  const route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',config.appId,config.chatId,row.root);
  if(route?.task!==row.task)throw Error('群观察通知原话题已变化');
  const out=store.send(config.chatId,row.root,body);
  store.run('UPDATE outbox SET owner_report=1 WHERE id=?',out);
  store.run("UPDATE group_observation_reports SET state='queued',outbox=?,source_state=?,updated=? WHERE app=? AND chat=? AND job=? AND state='pending'",
    out,sourceState,Date.now(),config.appId,config.chatId,row.job);
  return out;
}

async function ownerPresent(transport,config){
  try{return typeof transport.ownerMember==='function'&&await transport.ownerMember(config.chatId,config.owner)===true;}
  catch{return false;}
}

/** Evaluate a verified association in an isolated fork of its original session. */
export async function executeGroupObservation({store,config,transport,job,runner=runConversation,signal}={}){
  if(!store||!job||job.kind!=='group-observation'||typeof job.id!=='string'||typeof runner!=='function')throw Error('群观察执行入口无效');
  ensureReports(store);
  const prior=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,job.id);
  if(prior?.state==='evaluated')return {completed:true,duplicate:true};
  const loaded=await loadObservation({store,config,transport,jobId:job.id});
  if(!loaded.task.session)throw Error('群观察缺少原任务会话');
  signal?.throwIfAborted();
  // The approved instruction is applied at the developer layer. The bridge
  // forks the original session without mutating it and disables all tools.
  const result=await runner(loaded.task,'group-observation',JSON.stringify({groupObservation:loaded.groupObservation}),
    {config,referenceOnly:true,signal});
  signal?.throwIfAborted();
  const output=checkedResult(result,loaded.task);
  const member=output.ownerReport?await ownerPresent(transport,config):false;
  // Re-read after all asynchronous steps. A changed, withdrawn, moved or
  // cancelled source can never produce a stale outbox or a fresh decision.
  const fresh=await loadObservation({store,config,transport,jobId:job.id});
  signal?.throwIfAborted();
  if(fresh.root!==loaded.root||fresh.task.id!==loaded.task.id||fresh.task.session!==loaded.task.session
    ||JSON.stringify(fresh.groupObservation)!==JSON.stringify(loaded.groupObservation))throw Error('群观察来源或原任务已变化');
  return atomic(store,()=>{
    const completed=completeObservation({store,config,jobId:job.id,output});
    if(!completed.ownerReason)return {completed:true,ownerReport:'none'};
    const row={app:config.appId,chat:config.chatId,job:job.id,task:completed.task,root:completed.root,
      message:fresh.groupObservation.message,owner:config.owner,reason:completed.ownerReason};
    const holdRequired=needsDecision(row.reason)&&store.task(row.task).state==='ready';
    if(holdRequired)addObservationHold(store,row.task,{job:row.job,message:row.message,reason:row.reason,
      root:row.root,app:row.app,chat:row.chat,owner:row.owner,createdAt:Date.now()});
    store.run('INSERT INTO group_observation_reports(app,chat,job,task,root,message,owner,reason,state,hold_required,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      row.app,row.chat,row.job,row.task,row.root,row.message,row.owner,row.reason,'pending',Number(holdRequired),Date.now());
    const outbox=member?queueReport(store,config,row,reportBody(row.reason,row.message,fresh.groupObservation.text)):null;
    return {completed:true,ownerReport:outbox?'queued':'pending',outbox};
  });
}

/** Persist an internal failure without claiming that the model authorized it. */
export async function blockObservation({store,config,transport,jobId}={}){
  ensureReports(store);
  const observation=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,jobId);
  const job=store.one('SELECT * FROM jobs WHERE id=?',jobId);
  if(!observation||!job||job.kind!=='group-observation'||job.task!==observation.task)throw Error('群观察阻塞来源不匹配');
  if(observation.state==='blocked')return {blocked:true,duplicate:true};
  const member=await ownerPresent(transport,config);
  return atomic(store,()=>{
    const row=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,jobId);
    const current=store.one('SELECT * FROM jobs WHERE id=?',jobId),task=store.task(observation.task);
    let input;try{input=JSON.parse(current?.input||'');}catch{throw Error('群观察阻塞输入无效');}
    if(!row||row.state!=='queued'||!current||current.task!==row.task||current.kind!=='group-observation'
      ||!['pending','running'].includes(current.state)||input.observation!==true||input.referenceOnly!==true
      ||input.observationMessage!==row.message||input.event||input.consultationResult||input.continuationOf
      ||task.owner!==config.owner||task.project!==config.project||task.runtime!==config.runtime||!task.session)
      throw Error('群观察阻塞绑定已变化');
    if(['paused','cancelled','uncertain','failed','waiting_approval'].includes(task.state))throw Error('原任务当前不能处理群观察');
    const route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',config.appId,config.chatId,row.root);
    const subject=new TaskIsolation(store,config).subject(task);
    if(route?.task!==task.id||!subject||digest([subject,task.session])!==row.subject_hash)throw Error('群观察阻塞对象或会话已变化');
    const pending=store.one(`SELECT id FROM jobs WHERE task=? AND state IN ('pending','running') AND kind='conversation'
      AND json_extract(input,'$.continuationOf') IS NOT NULL LIMIT 1`,task.id);
    if(pending)addObservationHold(store,task.id,{job:jobId,message:row.message,reason:'blocked',root:row.root,
      app:config.appId,chat:config.chatId,owner:config.owner,createdAt:Date.now()});
    store.run("UPDATE group_observations SET state='blocked',updated=? WHERE job=?",Date.now(),jobId);
    store.run("UPDATE jobs SET state='failed',error='群观察来源暂未能核实' WHERE id=?",jobId);
    const report={app:config.appId,chat:config.chatId,job:jobId,task:task.id,root:row.root,message:row.message,owner:config.owner,reason:'blocked'};
    store.run('INSERT INTO group_observation_reports(app,chat,job,task,root,message,owner,reason,state,hold_required,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      report.app,report.chat,report.job,report.task,report.root,report.message,report.owner,report.reason,'pending',Number(!!pending),Date.now());
    const outbox=member?queueReport(store,config,report,reportBody('blocked',row.message,'')):null;
    return {blocked:true,ownerReport:outbox?'queued':'pending',outbox,held:!!pending};
  });
}

function sourceHash(raw,config){
  const row=projectVisibleMessage(raw,{app:config.appId,chat:config.chatId,botId:config.botId});
  return {row,hash:digest({message:row.id,created:row.created,sender:row.sender,type:row.senderType,
    updated:raw.update_time==null?null:String(raw.update_time),edited:raw.updated===true,
    root:row.root,parent:row.parent,text:row.text,partial:row.partial})};
}

async function sourceStatus(observation,config,transport){
  let refs;try{refs=JSON.parse(observation.evidence);}catch{return {status:'invalid'};}
  if(!messageId(observation.message)||!/^[a-f0-9]{64}$/.test(observation.event_hash||'')
    ||!Array.isArray(refs)||!refs.length||refs.length>4
    ||!refs.every(ref=>messageId(ref?.message)&&/^[a-f0-9]{64}$/.test(ref.hash||'')))return {status:'invalid'};
  let changed=false,text='';
  for(const ref of [{message:observation.message,hash:observation.event_hash},...refs]){
    let raw;
    try{raw=await transport.getMessage(ref.message);}
    catch(error){if(error?.code==='MESSAGE_DELETED'){changed=true;continue;}return {status:'retry'};}
    if(!raw||raw.deleted||raw.message_id!==ref.message){changed=true;continue;}
    try{
      const value=sourceHash(raw,config);
      if(ref.message===observation.message)text=value.row.text;
      if(value.hash!==ref.hash)changed=true;
    }catch{changed=true;}
  }
  return {status:changed?'changed':'original',text};
}

/** Check the same durable outbox immediately before its first send. */
export async function verifyObservationReport({store,config,transport,out}={}){
  ensureReports(store);
  const report=store.one('SELECT * FROM group_observation_reports WHERE app=? AND chat=? AND outbox=?',config.appId,config.chatId,out?.id);
  if(!report)return {applicable:false};
  const stale=()=>({applicable:true,status:'stale'}),retry=()=>({applicable:true,status:'retry'});
  const current=store.one('SELECT * FROM outbox WHERE id=?',out.id);
  if(!current||current.state!=='pending'||current.attempts!==0||out.attempts!==0||current.body!==out.body
    ||current.chat!==config.chatId||current.root!==report.root||current.owner_report!==1
    ||report.state!=='queued'||report.owner!==config.owner||!reasons.has(report.reason)
    ||!['original','changed'].includes(report.source_state))return stale();
  const task=store.task(report.task);
  const route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',config.appId,config.chatId,report.root);
  const observation=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,report.job);
  if(task.owner!==config.owner||['cancelled','paused','uncertain','failed'].includes(task.state)||route?.task!==task.id
    ||!observation||observation.task!==task.id||observation.root!==report.root||observation.message!==report.message
    ||(report.reason==='blocked'?observation.state!=='blocked':observation.state!=='evaluated')
    ||(report.hold_required&&!hasObservationHold(store,task.id,report.job)))return stale();
  if(!await ownerPresent(transport,config))return retry();
  let expected;
  if(report.reason==='blocked')expected=reportBody('blocked',report.message,'');
  else{
    const status=await sourceStatus(observation,config,transport);
    if(status.status==='retry')return retry();
    if(status.status==='invalid'||status.status!==report.source_state)return stale();
    expected=reportBody(report.reason,report.message,status.text,{changed:status.status==='changed'});
  }
  // Recheck locally after the awaits; the caller must not replace this UUID.
  const again=store.one('SELECT * FROM outbox WHERE id=?',out.id),latest=store.task(task.id);
  if(!again||again.state!=='pending'||again.attempts!==0||again.body!==expected||again.body!==out.body
    ||latest.owner!==config.owner||['cancelled','paused','uncertain','failed'].includes(latest.state)
    ||(report.hold_required&&!hasObservationHold(store,task.id,report.job)))return stale();
  return {applicable:true,status:'ok'};
}

/** Retry only report delivery, never the original model turn or its task. */
export async function flushObservationReports({store,config,transport}={}){
  ensureReports(store);
  const rows=store.all("SELECT * FROM group_observation_reports WHERE app=? AND chat=? AND state='pending' ORDER BY updated LIMIT 20",config.appId,config.chatId);
  if(!rows.length||!await ownerPresent(transport,config))return {queued:0};
  let count=0;
  for(const report of rows){
    const observation=store.one('SELECT * FROM group_observations WHERE app=? AND chat=? AND job=?',config.appId,config.chatId,report.job);
    if(!observation||!['evaluated','blocked'].includes(observation.state)||observation.task!==report.task||observation.root!==report.root||observation.message!==report.message)continue;
    let current='',changed=false;
    if(report.reason!=='blocked'){
      const status=await sourceStatus(observation,config,transport);
      if(status.status==='retry'||status.status==='invalid')continue;
      current=status.text;changed=status.status==='changed';
    }
    atomic(store,()=>{
      const row=store.one("SELECT * FROM group_observation_reports WHERE app=? AND chat=? AND job=? AND state='pending'",config.appId,config.chatId,report.job);
      if(!row||row.owner!==config.owner||store.task(row.task).owner!==config.owner)return;
      if(['cancelled','paused'].includes(store.task(row.task).state)){
        store.run("UPDATE group_observation_reports SET state='cancelled',updated=? WHERE app=? AND chat=? AND job=?",Date.now(),config.appId,config.chatId,row.job);return;
      }
      // Do not reintroduce a stale confirmation request after the owner has
      // already explicitly resumed or replaced the original task.
      if(row.hold_required&&!hasObservationHold(store,row.task,row.job)){
        store.run("UPDATE group_observation_reports SET state='cancelled',updated=? WHERE app=? AND chat=? AND job=?",Date.now(),config.appId,config.chatId,row.job);return;
      }
      queueReport(store,config,row,reportBody(row.reason,row.message,current||'',{changed}),{sourceState:changed?'changed':'original'});count++;
    });
  }
  return {queued:count};
}
