import {normalizeSubject,subjectOf,matchesReview} from './task-subject.mjs';
import {decode} from './conversations.mjs';

const atomic=(s,fn)=>s.db.isTransaction?fn():s.tx(fn);
const message=id=>typeof id==='string'&&/^om_[\w-]+$/.test(id);

export class TaskIsolation {
  constructor(store,config){
    this.s=store;this.c=config;
    store.db.exec(`CREATE TABLE IF NOT EXISTS task_result_quarantine(
      app TEXT NOT NULL,chat TEXT NOT NULL,task TEXT NOT NULL REFERENCES tasks(id),
      message TEXT NOT NULL,source_chat TEXT NOT NULL,source_root TEXT NOT NULL,sender TEXT NOT NULL,
      expected TEXT NOT NULL,declared TEXT NOT NULL,reason TEXT NOT NULL,body TEXT NOT NULL,
      partial INTEGER NOT NULL,created INTEGER NOT NULL,notice TEXT,
      PRIMARY KEY(app,chat,message));`);
  }
  directory(){
    const rows=this.s.all(`SELECT t.*,c.root FROM tasks t JOIN conversations c ON c.task=t.id
      WHERE c.app=? AND c.chat=? AND t.owner=? AND t.project=? ORDER BY c.rowid`,
      this.c.appId,this.c.chatId,this.c.owner,this.c.project);
    const entries=[...new Map(rows.reverse().map(row=>[row.id,row])).values()];
    const known=[];
    for(const row of entries){
      const saved=this.s.one('SELECT value FROM meta WHERE key=?','task-subject:'+row.id);
      const original=this.s.one(`SELECT id,body FROM conversation_messages
        WHERE app=? AND chat=? AND root=? AND sender=? AND sender_type IN ('user','local') ORDER BY rowid LIMIT 1`,
        this.c.appId,this.c.chatId,row.root,this.c.owner);
      row.original=original;
      row.subject=saved?normalizeSubject(JSON.parse(saved.value).subject):null;
      if(!row.subject&&original){const found=subjectOf(original.body);if(found.status==='resolved')row.subject=found.subject;}
      if(row.subject)known.push(row.subject);
    }
    for(const row of entries){
      if(!row.subject&&row.original){const found=subjectOf(row.original.body,{knownSubjects:known});if(found.status==='resolved')row.subject=found.subject;}
      if(row.subject)this.s.run('INSERT OR IGNORE INTO meta VALUES(?,?)','task-subject:'+row.id,
        JSON.stringify({subject:row.subject,message:row.original?.id||null}));
    }
    return entries;
  }
  subject(task){return this.directory().find(row=>row.id===task.id)?.subject||null;}
  declared(text){return subjectOf(text,{knownSubjects:this.directory().map(row=>row.subject).filter(Boolean)});}
  conflict(task,text){
    const expected=this.subject(task);if(!expected)return null;
    const found=this.declared(text);
    if(found.status==='none'||found.status==='resolved'&&(found.subject===expected||found.subject==='task:'+task.id))return null;
    return {expected,declared:found.subject||JSON.stringify(found.candidates),reason:found.status==='ambiguous'?'ambiguous-object':'object-mismatch'};
  }
  isolated(task,id){return !!this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND chat=? AND task=? AND message=?',this.c.appId,this.c.chatId,task.id,id);}
  quarantine(task,link,event,conclusion,{notify=true}={}){
    const conflict=this.conflict(task,conclusion.text);if(!conflict)return null;
    return atomic(this.s,()=>{
      const old=this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND chat=? AND message=?',this.c.appId,this.c.chatId,event.id);
      if(old)return {quarantined:true,duplicate:true,task:task.id};
      const out=notify?this.s.send(this.c.chatId,link.root,
        `<at user_id="${this.c.owner}">任务发起人</at>\n${task.id} 收到对象不一致或归属不明确的协作结果，已隔离，未计入当前任务或据此执行。请在正确的原任务话题明确后续范围。\n来源消息：${event.id}`):null;
      this.s.run(`INSERT INTO task_result_quarantine(app,chat,task,message,source_chat,source_root,sender,expected,declared,reason,body,partial,created,notice)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,this.c.appId,this.c.chatId,task.id,event.id,event.chat,link.target_root,event.sender,
        conflict.expected,conflict.declared,conflict.reason,conclusion.text.slice(0,12000),conclusion.partial?1:0,Date.now(),out);
      return {quarantined:true,task:task.id};
    });
  }
  history(task,rows){
    return rows.filter(row=>!this.isolated(task,row.id)&&!this.conflict(task,row.body));
  }
  pending(task,rows){return rows.filter(row=>!this.isolated(task,row.message)&&!this.conflict(task,row.text));}
  reference(task,value,reviewSubject=null){
    if(!value)return value;
    const allowed=row=>!this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND message=?',this.c.appId,row.id)
      &&(reviewSubject?matchesReview(row.text,reviewSubject):!this.conflict(task,row.text));
    if(Array.isArray(value.candidates)){
      let changed=false;
      const candidates=value.candidates.flatMap(candidate=>{
        const items=candidate.items.filter(allowed);
        if(items.length===candidate.items.length)return [candidate];
        changed=true;
        // A removed root cannot continue supplying a cached title or a guessed
        // topic identity through its surviving replies.
        if(!items.some(item=>item.id===candidate.root))return [];
        return [{...candidate,title:items.find(item=>item.id===candidate.root).text.split('\n')[0].slice(0,120),items,
          partial:candidate.partial||items.length!==candidate.items.length}];
      });
      if(!changed)return value;
      return {...value,candidates,available:candidates.length>0,ambiguous:candidates.length>1,
        partial:value.partial||candidates.length!==value.candidates.length||candidates.some(candidate=>candidate.partial)};
    }
    if(!Array.isArray(value.items))return value;
    const items=value.items.filter(allowed);
    return {...value,items,available:value.available&&items.length>0,partial:value.partial||items.length!==value.items.length};
  }
  context(task,job){
    let current=job,handoff=null;
    for(let i=0;current&&i<12;i++){
      const saved=this.s.one('SELECT value FROM meta WHERE key=?','task-handoff:'+current.id);
      if(saved){handoff=JSON.parse(saved.value);break;}
      const parent=JSON.parse(current.input).continuationOf;
      current=parent?this.s.one('SELECT id,input FROM jobs WHERE id=? AND task=?',parent,task.id):null;
    }
    return {task:task.id,subject:this.subject(task),handoff};
  }
  handoff(event,conversations){
    if(event.app!==this.c.appId||event.chat!==this.c.chatId||event.senderType!=='user'
      ||event.sender!==this.c.owner||event.privateReply||event.sourceChat||!message(event.id))return null;
    const protocol=decode(event.text);if(protocol.envelope||protocol.invalid)return null;
    const source=conversations.route(event);if(!source)return null;
    const current=this.s.task(source.task);if(current.owner!==this.c.owner)return null;
    const key='owner-task-route:'+event.app+':'+event.id,old=this.s.one('SELECT value FROM meta WHERE key=?',key);
    if(old)return {...JSON.parse(old.value),duplicate:true};
    if(this.s.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',event.app,event.id))return {duplicate:true};
    const directory=this.directory(),found=subjectOf(event.text,{knownSubjects:directory.map(row=>row.subject).filter(Boolean)});
    if(found.status==='none')return null;
    const selected=found.status==='resolved'?directory.filter(row=>row.subject===found.subject||'task:'+row.id===found.subject):[];
    if(selected.length===1&&selected[0].id===current.id)return null;
    // No subject binding means an ordinary topic may discuss several objects.
    // Only a unique, explicitly named existing task can move an instruction.
    if(!selected.length&&!this.subject(current))return null;
    return atomic(this.s,()=>{
      if(this.s.one('SELECT value FROM meta WHERE key=?',key))return {duplicate:true};
      const record=(result,text)=>{
        this.s.send(this.c.chatId,source.root,text);
        this.s.run('INSERT INTO meta VALUES(?,?)',key,JSON.stringify(result));return result;
      };
      if(selected.length!==1)return record({blocked:'ambiguous-task'},
        '这条指令没有唯一匹配的已有任务。请提供任务编号或原话题，未切换任务或继续当前对象的操作。');
      const target=selected[0];
      if(['paused','cancelled','uncertain','waiting_approval'].includes(target.state))return record({blocked:'target-protected'},
        `${target.id} 当前受保护，未恢复或扩大授权。请先核对该任务状态。`);
      const requestId='handoff-'+event.id;
      this.s.db.exec('SAVEPOINT owner_task_handoff');
      try{conversations.localFollow({task:target.id,requestId,request:event.text});}
      catch(error){
        this.s.db.exec('ROLLBACK TO owner_task_handoff; RELEASE owner_task_handoff');
        return record({blocked:'target-unavailable'},`${target.id} 尚不能接收新指令，未启动执行器。请先核对其运行状态。`);
      }
      this.s.db.exec('RELEASE owner_task_handoff');
      const job=this.s.one("SELECT id,input FROM jobs WHERE task=? AND json_extract(input,'$.event.id')=? ORDER BY rowid DESC LIMIT 1",target.id,'local:'+requestId);
      if(!job)throw Error('未能持久登记任务转交');
      const input=JSON.parse(job.input);input.event.source='owner-task-handoff';
      this.s.run('UPDATE jobs SET input=? WHERE id=?',JSON.stringify(input),job.id);
      this.s.run('INSERT INTO meta VALUES(?,?)','task-handoff:'+job.id,
        JSON.stringify({fromTask:current.id,chat:event.chat,root:source.root,message:event.id}));
      this.s.run('INSERT OR IGNORE INTO job_reactions(job,message) VALUES(?,?)',job.id,event.id);
      return record({queued:true,task:target.id,handoff:true},
        `这条指令已转回 ${target.id} 的原话题继续：${target.subject||target.id}。两个任务的上下文保持独立。\n原话题消息：${target.root}`);
    });
  }
}
