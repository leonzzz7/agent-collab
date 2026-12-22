// A result retry reassesses verified external evidence; it never owns an
// execution journal or grants permission to continue the original task.
export class ReadonlyResultRetry {
  constructor(store,config,obligations){this.s=store;this.c=config;this.obligations=obligations;}
  get(job){
    const row=this.s.one('SELECT value FROM meta WHERE key=?','readonly-result:'+job.id);
    return row?JSON.parse(row.value):null;
  }
  write(job,value){
    this.s.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      'readonly-result:'+job.id,JSON.stringify(value));
  }
  blocked(job,task,input,record,{recovering=false}={}){
    const current=this.s.task(task.id),origin=this.s.one('SELECT rowid,task FROM jobs WHERE id=?',record.origin);
    if(!origin||origin.task!==task.id||current.owner!==this.c.owner||task.owner!==current.owner
      ||current.session!==record.session||['paused','cancelled','failed','waiting_approval'].includes(current.state)
      ||current.state==='uncertain'&&!recovering)return '任务或会话绑定已变化';
    if(this.s.one(`SELECT id FROM jobs WHERE task=? AND rowid>? AND kind='conversation'
      AND json_extract(input,'$.continuationOf') IS NULL
      AND json_extract(input,'$.event.sender')=? AND json_extract(input,'$.event.senderType') IN ('user','local') LIMIT 1`,
      task.id,origin.rowid,this.c.owner))return '已有本人新指令，优先处理新指令';
    if(!input.consultationResult||input.notice||input.referenceOnly||input.continuationOf
      ||this.s.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+task.id)
      ||!this.obligations.source(current,input))return '回接来源或关联已变化';
    const obligation=this.s.one(`SELECT state,outputs FROM collaboration_obligations
      WHERE app=? AND chat=? AND task=? AND source_message=?`,this.c.appId,this.c.chatId,task.id,input.event.id);
    if(!obligation||obligation.state!=='pending'||JSON.parse(obligation.outputs).length)return '协作结果已处置或已登记投递，未重复生成';
    return null;
  }
  start(job,task,input){
    const old=this.get(job);
    if(old){
      const reason=this.blocked(job,task,input,old);
      if(reason){this.s.run("UPDATE jobs SET state='cancelled',error=? WHERE id=?",reason,job.id);return false;}
      return true;
    }
    if(job.kind!=='conversation'||!task.session||!input.consultationResult||input.notice
      ||input.referenceOnly||input.continuationOf||!this.obligations.source(task,input))return false;
    const record={origin:job.id,attempt:0,session:task.session,executor:null};
    if(this.blocked(job,task,input,record))return false;
    this.write(job,record);return true;
  }
  executor(job,executor){
    if(!Number.isSafeInteger(executor?.pid)||executor.pid<=0||!['running','closed'].includes(executor.state))throw Error('只读回接执行器状态无效');
    const record=this.get(job);if(!record)throw Error('只读回接缺少持久重试记录');
    this.write(job,{...record,executor});
  }
  completed(job,task,error){
    const record=this.get(job),result=error.completedResult;
    return record&&error.executorExited&&record.executor?.state==='closed'&&result?.completed===true
      &&result.session===record.session&&!this.blocked(job,task,JSON.parse(job.input),record)?result:null;
  }
  reportFailure(task,input,exhausted){
    const notice=exhausted?'只读结果回接已自动重试 1 次，仍未完成。':'只读协作结果暂未处理完成。';
    const mention=this.c.chatType==='p2p'?'':`<at user_id="${task.owner}">任务发起人</at>\n`;
    this.s.send(this.c.chatId,input.replyRoot,mention+task.id+' '+notice+'已保留协作待办，将按原授权继续剩余阶段。');
  }
  // Recover only a read-only interruption with a pre-existing owner phase.
  // No executor proof, changed source, or concurrent work leaves it uncertain.
  recoverInterrupted(progress){
    const jobs=this.s.all(`SELECT j.* FROM jobs j JOIN tasks t ON t.id=j.task
      JOIN meta m ON m.key='readonly-result:'||j.id
      WHERE j.state='uncertain' AND t.state='uncertain' AND t.owner=? AND j.progress IS NULL
      AND NOT EXISTS(SELECT 1 FROM jobs other WHERE other.task=j.task AND other.id!=j.id
        AND other.state IN ('uncertain','running','waiting_approval'))`,this.c.owner);
    for(const job of jobs)this.s.tx(()=>{
      const record=this.get(job),task=this.s.task(job.task),input=JSON.parse(job.input);
      const pid=record?.executor?.pid;
      if(task.state!=='uncertain'||!Number.isSafeInteger(pid)||pid<=0||record.queued
        ||!progress.pendingPhase(task,input.replyRoot))return;
      if(record.executor.state!=='closed'){
        try{process.kill(pid,0);return;}catch(e){if(e.code!=='ESRCH')return;}
      }
      if(this.blocked(job,task,input,record,{recovering:true}))return;
      this.s.run("UPDATE tasks SET state='ready' WHERE id=?",task.id);
      record.executor.state='closed';this.write(job,record);
      this.s.run("UPDATE jobs SET state='failed',error='只读协作回接中断，原执行器已退出' WHERE id=?",job.id);
      if(record.attempt>=1)this.reportFailure(task,input,true);
      else this.queueRetry(job,task,input,record);
    });
  }
  queueRetry(job,task,input,record){
    const next=this.s.queue(task.id,'conversation',input);
    this.write({id:next},{origin:record.origin,attempt:1,session:record.session,executor:null});
    this.write(job,{...record,queued:next});
  }
  timeout(job,task,error){
    const record=this.get(job);
    if(!record||!error.executorExited||record.executor?.state!=='closed')return false;
    return this.s.tx(()=>{
      const input=JSON.parse(job.input),reason=this.blocked(job,task,input,record);
      if(reason){this.s.run("UPDATE jobs SET state='cancelled',error=? WHERE id=?",reason,job.id);return true;}
      if(record.attempt>=1){error.readonlyRetryExhausted=true;return false;}
      if(record.queued)return true;
      this.queueRetry(job,task,input,record);
      this.s.run("UPDATE jobs SET state='failed',error=? WHERE id=?",error.message,job.id);
      const mention=this.c.chatType==='p2p'?'':`<at user_id="${task.owner}">任务发起人</at>\n`;
      this.s.send(this.c.chatId,input.replyRoot,`${mention}${task.id} 只读结果汇总超时。原执行器已退出，将自动重试 1 次；不重放原任务或重发咨询。`,null,error.presentation);
      return true;
    });
  }
}
