// Reactions acknowledge queue/execution state; they never authorize or run work.
const legacyState=`CASE WHEN j.state='running' AND t.state NOT IN ('paused','cancelled','failed','uncertain','waiting_approval') THEN 'running'
  WHEN j.state='pending' AND t.state NOT IN ('paused','cancelled','failed','uncertain','waiting_approval') THEN 'queued' ELSE 'finished' END`;
function desiredState(store){
  if(!store.all('PRAGMA table_info(jobs)').some(x=>x.name==='progress'))return legacyState;
  const data=alias=>`CASE WHEN json_valid(${alias}.progress) THEN ${alias}.progress ELSE '{}' END`;
  const current=data('j'),phase=data('phase');
  const active=state=>`EXISTS(SELECT 1 FROM jobs phase WHERE phase.task=j.task AND phase.state='${state}'
    AND json_extract(${phase},'$.version')=1 AND json_extract(${phase},'$.run')=json_extract(${current},'$.run'))`;
  // The receipt belongs to the original message. Its processing state spans all
  // phases of the same logical run, including the gap between two executors.
  return `CASE WHEN t.state IN ('paused','cancelled','failed','uncertain','waiting_approval') THEN 'finished'
    WHEN json_extract(${current},'$.version')=1 AND json_type(${current},'$.run')='text'
      THEN CASE WHEN ${active('running')} THEN 'running' WHEN ${active('pending')} THEN 'queued' ELSE 'finished' END
    ELSE ${legacyState} END`;
}
export class ReactionFeedback {
  constructor(store,transport,{onChange=()=>{},replyTone}={}){
    this.replyTone=replyTone;
    this.s=store;this.t=transport;this.onChange=onChange;this.enabled=true;this.pending=null;this.dirty=false;
  }
  changed(){try{Promise.resolve(this.onChange()).catch(()=>{});}catch{}}
  phase(job){return this.s.one(`SELECT ${desiredState(this.s)} AS desired FROM jobs j JOIN tasks t ON t.id=j.task WHERE j.id=?`,job)?.desired;}
  disable(){this.enabled=false;}
  async stop(){this.disable();await this.pending;}
  flush(){
    if(!this.enabled||!this.t.ownReactions||!this.t.addReaction||!this.t.removeReaction)return Promise.resolve();
    this.dirty=true;
    if(this.pending)return this.pending;
    this.pending=Promise.resolve().then(async()=>{
      try{while(this.enabled&&this.dirty){this.dirty=false;await this.sync();}}
      catch{}
      finally{this.pending=null;}
    });
    return this.pending;
  }
  async sync(){
    const desired=desiredState(this.s);
    const rows=this.s.all(`SELECT r.*,${desired} AS desired FROM job_reactions r JOIN jobs j ON j.id=r.job JOIN tasks t ON t.id=j.task
      WHERE r.settled=0 AND (r.phase!=${desired} OR (r.attempts<3 AND r.retry_at<=?
        AND (r.received IS NULL OR (${desired}='running' AND r.processing IS NULL) OR ${desired}='finished')))
      ORDER BY CASE WHEN ${desired}='finished' THEN 0 ELSE 1 END,r.rowid LIMIT 20`,Date.now());
    for(const row of rows){
      if(!this.enabled)return;
      if(row.phase!==row.desired){
        this.s.run('UPDATE job_reactions SET phase=?,attempts=0,retry_at=0,error=NULL WHERE job=?',row.desired,row.job);
        row.attempts=0;
      }
      try{
        if(row.desired==='finished'){
          // Never add a receipt after completion. Full lists also recover IDs
          // lost between remote success and the local ledger commit.
          for(const emoji of ['OK','OnIt','Typing']){
            if(!this.enabled)return;
            const ids=await this.t.ownReactions(row.message,emoji);
            for(const id of ids){if(!this.enabled)return;await this.t.removeReaction(row.message,id);}
          }
          if(!this.enabled)return;
          this.s.run('UPDATE job_reactions SET received=NULL,processing=NULL,settled=1,error=NULL WHERE job=?',row.job);
          this.changed();
          continue;
        }
        if(!row.received){
          const received=await this.ensure(row.message,'OK',()=>this.phase(row.job)!=='finished');
          if(!this.enabled)return;
          if(received)this.s.run('UPDATE job_reactions SET received=? WHERE job=?',received,row.job);
          else{this.dirty=true;continue;}
        }
        const current=()=>this.phase(row.job);
        if(current()!==row.desired){this.dirty=true;continue;}
        if(row.desired==='running'&&!row.processing){
          const processing=await this.ensure(row.message,'OnIt',()=>current()==='running');
          if(!this.enabled)return;
          if(processing)this.s.run('UPDATE job_reactions SET processing=? WHERE job=?',processing,row.job);
          else this.dirty=true;
        }
        this.s.run('UPDATE job_reactions SET error=NULL WHERE job=?',row.job);
      }catch{
        if(!this.enabled)return;
        this.s.run("UPDATE job_reactions SET attempts=attempts+1,retry_at=?,error='表情同步失败；不影响任务执行' WHERE job=?",
          Date.now()+30000*(row.attempts+1),row.job);
        this.fallback(row.job);
      }
    }
  }
  fallback(job){
    if(!this.enabled||this.phase(job)==='finished')return;
    let queued=false;
    this.s.tx(()=>{
      const row=this.s.one('SELECT r.received,r.fallback,j.input FROM job_reactions r JOIN jobs j ON j.id=r.job WHERE r.job=?',job);
      if(!row||row.received||row.fallback)return;
      const input=JSON.parse(row.input),event=input.event;
      if(event?.privateReply||event?.senderType!=='user')return;
      const id=this.s.send(event.chat,input.replyRoot||event.root||event.id,this.replyTone==='baymax'
        ?'你的消息我收到了。刚才没能点上表情，跟你说一声。':'已收到任务。接收表情暂时不可用。');
      this.s.run('UPDATE job_reactions SET fallback=? WHERE job=?',id,job);queued=true;
    });
    if(queued)this.changed();
  }
  async ensure(message,emoji,wanted=()=>true){
    const ids=await this.t.ownReactions(message,emoji);
    if(!this.enabled||!wanted())return null;
    return ids[0]||await this.t.addReaction(message,emoji);
  }
}
