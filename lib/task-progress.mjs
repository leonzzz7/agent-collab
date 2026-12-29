// Private, task-scoped recovery records. A model checkpoint is a claim to
// reconcile, never proof that a command or remote side effect completed.
const modes=new Set(['execute','reconcile']);
const checkpointStates=new Set(['continue','complete','blocked']);
const labels=new Set(['执行命令','修改文件','调用外部工具','工具调用','检索网页','查看图片','生成图片','协作任务','压缩上下文']);
const stepStates=new Set(['inProgress','completed','failed','declined','interrupted','unknown']);
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const plain=x=>!!x&&typeof x==='object'&&!Array.isArray(x);
const text=(x,max)=>typeof x==='string'&&x.trim().length>0&&x.length<=max;
const bytes=x=>Buffer.byteLength(JSON.stringify(x),'utf8');
const initial=run=>({version:1,run,phase:0,mode:'execute',recoveries:0,checkpoint:null,
  trace:null,previousTrace:null,revision:0,final:null,outputs:[],executor:null,baseline:null,stalled:0});
const sameProgress=(a,b)=>!!a&&!!b&&JSON.stringify([a.completed,a.remaining,a.uncertain])===JSON.stringify([b.completed,b.remaining,b.uncertain]);

export function normalizeCheckpoint(value){
  if(!plain(value)||Object.keys(value).sort().join(',')!=='completed,remaining,status,summary,uncertain'
    ||!checkpointStates.has(value.status)||!text(value.summary,2000)
    ||!Array.isArray(value.completed)||value.completed.length>40
    ||!['remaining','uncertain'].every(k=>Array.isArray(value[k])&&value[k].length<=40&&value[k].every(x=>text(x,2000)))
    ||!value.completed.every(x=>plain(x)&&Object.keys(x).sort().join(',')==='evidence,step'&&text(x.step,500)&&text(x.evidence,2000))
    ||bytes(value)>30000)throw Error('任务阶段检查点格式无效或超出限制');
  return {status:value.status,summary:value.summary,
    completed:value.completed.map(x=>({step:x.step,evidence:x.evidence})),
    remaining:[...value.remaining],uncertain:[...value.uncertain]};
}

// Keep only the existing execution presentation's structural summary. Arguments,
// tool results, assistant prose and token usage must not enter this record.
function normalizeTrace(value){
  if(!plain(value))throw Error('执行摘要格式无效');
  const source=Array.isArray(value.steps)?value.steps:[];
  const steps=source.slice(0,50).map(x=>({
    label:labels.has(x?.label)?x.label:'工具调用',
    status:stepStates.has(x?.status)?x.status:'unknown',
    ...(integer(x?.durationMs)?{durationMs:x.durationMs}:{}),
    ...(Number.isSafeInteger(x?.exitCode)?{exitCode:x.exitCode}:{})
  }));
  return {steps,stepCount:integer(value.stepCount)?Math.max(value.stepCount,source.length):source.length,
    stepsIncomplete:value.stepsIncomplete===true||source.length>50};
}

export class TaskProgress {
  constructor(store,config){
    this.s=store;this.c=config;
    if(!store.all('PRAGMA table_info(jobs)').some(x=>x.name==='progress'))store.db.exec('ALTER TABLE jobs ADD COLUMN progress TEXT');
  }
  get(jobId){
    const row=this.s.one('SELECT progress FROM jobs WHERE id=?',jobId);
    if(!row?.progress)return null;
    const value=JSON.parse(row.progress);
    if(value.version!==1)throw Error('任务进度版本不受支持');
    return value;
  }
  write(jobId,value){this.s.run('UPDATE jobs SET progress=? WHERE id=?',JSON.stringify(value),jobId);return value;}
  start(job){
    const row=this.s.one('SELECT id FROM jobs WHERE id=?',job.id);
    if(!row)throw Error('未知任务轮次');
    return this.get(job.id)||this.write(job.id,initial(job.id));
  }
  recordTrace(jobId,trace){
    const progress=this.get(jobId);if(!progress)return null;
    const value=normalizeTrace(trace);
    if(JSON.stringify(value)!==JSON.stringify(progress.trace)){
      progress.trace=value;progress.revision++;progress.final=null;
      this.write(jobId,progress);
    }
    return progress;
  }
  recordFinal(jobId,result){
    const progress=this.get(jobId);if(!progress)return null;
    if(!plain(result)||!text(result.session,200)||typeof result.text!=='string'||result.text.length>50000)throw Error('阶段结果候选格式无效');
    const value={session:result.session,text:result.text,presentation:result.presentation??null};
    if(bytes(value)>50000)throw Error('阶段结果候选超出限制');
    progress.final={...JSON.parse(JSON.stringify(value)),revision:progress.revision};
    return this.write(jobId,progress);
  }
  saveCheckpoint(jobId,checkpoint){
    const progress=this.get(jobId);if(!progress)return null;
    progress.checkpoint=normalizeCheckpoint(checkpoint);
    return this.write(jobId,progress);
  }
  recordExecutor(jobId,executor){
    const progress=this.get(jobId);if(!progress)return null;
    if(!plain(executor)||!Number.isSafeInteger(executor.pid)||executor.pid<=0||!['running','closed'].includes(executor.state))throw Error('执行器身份无效');
    if(progress.executor&&progress.executor.pid!==executor.pid&&progress.executor.state==='running')throw Error('原执行器尚未关闭');
    progress.executor={pid:executor.pid,state:executor.state};
    return this.write(jobId,progress);
  }
  recordOutputs(jobId,ids){
    const progress=this.get(jobId);if(!progress)return null;
    if(!Array.isArray(ids)||ids.length>50||!ids.every(id=>text(id,100)&&this.s.one('SELECT id FROM outbox WHERE id=?',id)))throw Error('结果投递记录无效');
    const outputs=[...new Set([...progress.outputs,...ids])];
    if(outputs.length>50)throw Error('结果投递记录超出限制');
    progress.outputs=outputs;
    return this.write(jobId,progress);
  }
  delivered(out){
    const key='progress:handoff:'+out.id;
    const saved=this.s.one('SELECT value FROM meta WHERE key=?',key);
    if(!saved)return;
    const {job,root,owner,mention}=JSON.parse(saved.value);
    this.s.run('DELETE FROM meta WHERE key=?',key);
    const task=this.s.one(`SELECT t.* FROM tasks t JOIN jobs j ON j.task=t.id
      JOIN conversations c ON c.task=t.id WHERE j.id=? AND j.state='done'
      AND c.app=? AND c.chat=? AND c.root=?`,job,this.c.appId,this.c.chatId,root);
    if(!task||owner!==this.c.owner||task.owner!==owner||['paused','cancelled','uncertain'].includes(task.state))return;
    const notice=this.s.send(this.c.chatId,root,`${task.id} 的协作请求已送达，后续结论会回到本话题。`);
    if(mention)this.s.run('UPDATE outbox SET owner_report=1 WHERE id=?',notice);
    this.recordOutputs(job,[notice]);
  }
  // Only an already scheduled phase of the original owner run may survive a
  // callback. Neither the callback nor an old checkpoint can create one.
  pendingPhase(task,root){
    if(task.owner!==this.c.owner)return null;
    return this.s.one(`SELECT j.id FROM jobs j JOIN jobs parent
      ON parent.id=json_extract(j.input,'$.continuationOf') AND parent.task=j.task
      WHERE j.task=? AND j.kind='conversation' AND j.state='pending'
        AND json_extract(j.input,'$.replyRoot')=? AND json_extract(j.input,'$.event.sender')=?
        AND json_extract(j.input,'$.event.senderType') IN ('user','local')
        AND json_extract(j.input,'$.event.id')=json_extract(parent.input,'$.event.id')
        AND json_extract(j.progress,'$.run')=json_extract(parent.progress,'$.run')
        AND json_extract(j.progress,'$.phase')=json_extract(parent.progress,'$.phase')+1
        AND parent.state IN ('done','failed') LIMIT 1`,task.id,root,this.c.owner);
  }
  canContinue(job,mode,checkpoint){
    if(!modes.has(mode))throw Error('任务续接模式无效');
    const progress=this.get(job.id);if(!progress)return {ok:false,reason:'untracked-job'};
    const row=this.s.one('SELECT *,rowid AS sequence FROM jobs WHERE id=?',job.id);
    if(!row||row.task!==job.task||row.kind!=='conversation'||row.state!=='running')return {ok:false,reason:'job-not-running'};
    const task=this.s.task(row.task);
    if(task.owner!==this.c.owner)return {ok:false,reason:'owner-changed'};
    if(['paused','cancelled','waiting_approval','failed','uncertain'].includes(task.state))return {ok:false,reason:'task-protected'};
    if(progress.executor?.state==='running')return {ok:false,reason:'executor-running'};
    const pending=this.s.pendingOwnerInput(row.task,task.owner,row.sequence)
      ||this.s.one("SELECT id FROM jobs WHERE task=? AND state='pending' AND kind='execute' AND rowid>? LIMIT 1",row.task,row.sequence);
    if(pending)return {ok:false,reason:'new-input'};
    if(this.s.one("SELECT id FROM jobs WHERE task=? AND state IN ('pending','running','waiting_approval') AND json_extract(input,'$.continuationOf')=? LIMIT 1",row.task,row.id))return {ok:false,reason:'already-queued'};
    if(progress.phase>=11)return {ok:false,reason:'phase-limit'};
    if(mode==='reconcile'&&progress.recoveries>=2)return {ok:false,reason:'recovery-limit'};
    const value=checkpoint==null?progress.checkpoint:normalizeCheckpoint(checkpoint);
    if(mode==='execute'&&value?.uncertain.length)return {ok:false,reason:'unresolved-operations'};
    const unchanged=sameProgress(value,progress.baseline);
    if(unchanged&&progress.stalled>=1)return {ok:false,reason:'no-progress'};
    return {ok:true,reason:null};
  }
  // The caller owns the transaction that ends the old job and queues this one.
  // No authorization, task state or remote delivery changes occur here.
  queue(job,mode,checkpoint){
    if(!this.canContinue(job,mode,checkpoint).ok)return null;
    const progress=this.get(job.id),row=this.s.one('SELECT * FROM jobs WHERE id=?',job.id);
    const value=checkpoint==null?progress.checkpoint:normalizeCheckpoint(checkpoint);
    const input={...JSON.parse(row.input),continuationOf:row.id};
    if(mode==='execute'){
      delete input.observationJob;
      delete input.observationDigest;
    }
    const id=this.s.queue(row.task,row.kind,input,row.consult);
    const unchanged=sameProgress(value,progress.baseline);
    this.write(id,{...initial(progress.run),phase:progress.phase+1,mode,
      recoveries:progress.recoveries+(mode==='reconcile'?1:0),
      checkpoint:value,baseline:value,previousTrace:progress.trace,stalled:unchanged?progress.stalled+1:0});
    return id;
  }
}
