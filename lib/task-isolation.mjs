import {normalizeSubject,subjectOf,matchesReview,derivation} from './task-subject.mjs';
import {decode} from './conversations.mjs';
import {isVerifiedReassignedMessage} from './cross-result-reassignment.mjs';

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
  isolated(task,id){
    return !!this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND chat=? AND message=?',this.c.appId,this.c.chatId,id)
      &&!isVerifiedReassignedMessage(this.s,this.c,task,id);
  }
  reassignmentCandidate(conflict,event){
    const declared=normalizeSubject(conflict.declared);
    if(conflict.reason!=='object-mismatch'||!declared||!event?.chat||!event?.sender)return null;
    if(!this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_participants'"))return null;
    const targets=this.directory().filter(row=>row.subject===declared&&row.owner===this.c.owner
      &&row.project===this.c.project&&row.runtime===this.c.runtime&&['ready','waiting','done'].includes(row.state));
    if(targets.length!==1)return null;
    const target=targets[0];
    const links=this.s.all(`SELECT d.outbox FROM conversation_deliveries d
      JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
      JOIN outbox o ON o.id=d.outbox AND o.state='sent' AND o.remote=d.remote
      JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
      WHERE v.app=? AND v.chat=? AND v.task=? AND d.remote_chat=? AND x.state IN ('open','awaiting_final') AND x.deadline>?
        AND ((d.delivery='cross-group' AND d.peer=?) OR (d.delivery='registered' AND EXISTS
          (SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?)))`,
      this.c.appId,this.c.chatId,target.id,event.chat,Date.now(),event.sender,event.sender);
    return links.length===1?target:null;
  }
  quarantine(task,link,event,conclusion,{notify=true}={}){
    const conflict=this.conflict(task,conclusion.text);if(!conflict)return null;
    return atomic(this.s,()=>{
      const old=this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND chat=? AND message=?',this.c.appId,this.c.chatId,event.id);
      if(old)return {quarantined:true,duplicate:true,task:task.id};
      const candidate=notify?this.reassignmentCandidate(conflict,event):null;
      const detail=normalizeSubject(conflict.declared)?`\n当前任务对象：${conflict.expected}\n消息对象：${conflict.declared}`:'';
      const hint=candidate?`\n同一协作参与者的已登记候选任务：${candidate.id}；只有本人明确指定后才会转交。`:'';
      const out=notify?this.s.send(this.c.chatId,link.root,
        `<at user_id="${this.c.owner}">任务发起人</at>\n${task.id} 收到对象不一致或归属不明确的协作结果，已隔离，未计入当前任务或据此执行。${detail}${hint}\n来源消息：${event.id}`):null;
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
    const allowed=row=>(!this.s.one('SELECT message FROM task_result_quarantine WHERE app=? AND message=?',this.c.appId,row.id)
      ||isVerifiedReassignedMessage(this.s,this.c,task,row.id))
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
  // A repeated consultation with the same audience is one candidate. Never
  // select the latest audience, merge lists, or copy request/result bodies.
  audiences(parent){
    const {appId,chatId,owner,project}=this.c;
    const rows=this.s.all(`SELECT d.outbox,d.remote_chat,d.delivery,d.peer FROM conversation_deliveries d
      JOIN conversations c ON c.app=d.app AND c.chat=d.chat AND c.root=d.root
      JOIN tasks t ON t.id=c.task JOIN outbox o ON o.id=d.outbox
      WHERE c.task=? AND c.app=? AND c.chat=? AND t.owner=? AND t.project=?
        AND d.delivery IN ('registered','cross-group') AND o.state='sent' AND o.remote=d.remote
        AND d.remote_chat=o.chat AND d.target_root IS NOT NULL`,parent,appId,chatId,owner,project);
    const choices=new Map();
    for(const row of rows){
      const recipients=row.delivery==='registered'
        ?this.s.all('SELECT peer FROM conversation_participants WHERE outbox=? ORDER BY peer',row.outbox).map(x=>x.peer)
        :[row.peer];
      if(!recipients.length||recipients.length>8)return [];
      const audience={chat:row.remote_chat,recipients};
      choices.set(JSON.stringify(audience),audience);
    }
    return [...choices.values()];
  }
  derived(task,job){
    const saved=this.s.one('SELECT value FROM meta WHERE key=?','derived:'+task.id);
    if(!saved)return null;
    const {fromTask,message,reuse}=JSON.parse(saved.value);
    const event=JSON.parse(job.input).event;
    if(event?.id!=='local:start:derive-'+message)return null;
    if(event.senderType!=='local'||event.sender!==this.c.owner||task.owner!==this.c.owner||task.project!==this.c.project)
      throw Error('派生任务的本人或项目绑定已变化，未执行');
    const info={fromTask,message};
    if(reuse){
      const choices=this.audiences(fromTask);
      if(choices.length!==1)throw Error('原协作对象已变化，请在新话题明确目标群和参与者');
      Object.assign(info,choices[0]);
    }
    return info;
  }
  context(task,job){
    let current=job,handoff=null;
    for(let i=0;current&&i<12;i++){
      const saved=this.s.one('SELECT value FROM meta WHERE key=?','task-handoff:'+current.id);
      if(saved){handoff=JSON.parse(saved.value);break;}
      const parent=JSON.parse(current.input).continuationOf;
      current=parent?this.s.one('SELECT id,input FROM jobs WHERE id=? AND task=?',parent,task.id):null;
    }
    const derivedFrom=this.derived(task,job);
    return {task:task.id,subject:this.subject(task),handoff,...(derivedFrom?{derivedFrom}:{})};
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
    const directory=this.directory(),known=directory.map(row=>row.subject).filter(Boolean);
    const parent=directory.find(row=>row.id===current.id);
    const plan=parent&&this.c.runtime==='codex'&&derivation(event.text,parent.subject);
    const found=subjectOf(event.text,{knownSubjects:known});
    if(found.status==='none'&&!plan)return null;
    const targetSubject=plan?.subject||found.subject;
    const incompatible=plan?.ambiguous||plan?.subject&&found.candidates.some(x=>x!==plan.subject);
    const selected=incompatible||!targetSubject?[]:directory.filter(row=>row.subject===targetSubject||'task:'+row.id===targetSubject);
    if(selected.length===1&&selected[0].id===current.id)return null;
    // No subject binding means an ordinary topic may discuss several objects.
    // Only a unique, explicitly named existing task can move an instruction.
    if(!selected.length&&!plan&&!parent?.subject)return null;
    return atomic(this.s,()=>{
      if(this.s.one('SELECT value FROM meta WHERE key=?',key))return {duplicate:true};
      const record=(result,text)=>{
        this.s.send(this.c.chatId,source.root,text);
        this.s.run('INSERT INTO meta VALUES(?,?)',key,JSON.stringify(result));return result;
      };
      if(!selected.length&&plan&&!incompatible&&!targetSubject?.startsWith('task:')){
        if(!event.mentioned&&this.c.chatType!=='p2p')return record({blocked:'explicit-mention'},'如果想另开任务，请在这条指令里直接 @我。');
        if(event.attachments?.length||event.contentPartial||event.text.length>16000||event.id.length>93)
          return record({blocked:'incomplete-request'},'这条消息没法完整转入新任务。请另开话题，附上完整的任务内容和资料。');
        if(plan.reuse&&this.audiences(current.id).length!==1)
          return record({blocked:'ambiguous-audience'},'我还不能确定要沿用哪组协作对象。请告诉我目标群和参与者，我还没有发出邀请。');
        const pending=this.s.one(`SELECT l.task FROM local_topics l JOIN tasks t ON l.task=t.id
          JOIN meta m ON m.key='task-subject:'||l.task WHERE l.app=? AND l.root IS NULL
          AND t.owner=? AND t.project=? AND (json_extract(m.value,'$.subject')=? OR l.request=?)`,
          this.c.appId,this.c.owner,this.c.project,targetSubject,event.text);
        if(pending)return record({blocked:'pending-topic'},pending.task+' 的独立话题还没有投递回执，我没有重复创建。');
        const requestId='derive-'+event.id;
        const {task}=conversations.localStart({requestId,title:targetSubject||event.text.slice(0,80),request:event.text},true);
        this.s.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task,JSON.stringify({subject:targetSubject||'task:'+task,message:event.id}));
        this.s.run('INSERT INTO meta VALUES(?,?)','derived:'+task,JSON.stringify({fromTask:current.id,message:event.id,reuse:plan.reuse}));
        return record({created:task,task,derived:true},'我已为这件事单独建了任务 '+task+'。结果会回到新话题，原任务保持不变。');
      }
      if(selected.length!==1){
        const candidates=directory.filter(row=>found.candidates.includes(row.subject)||found.candidates.includes('task:'+row.id));
        return record({blocked:'ambiguous-task'},candidates.length
          ?'我还不能确定你指的是哪项任务。请回复任务编号：\n'+candidates.slice(0,6).map(t=>t.id+' · '+(t.subject||t.id)).join('\n')
          :'我还没找到对应的已有任务。要另开一项，请说“新建任务：”并附上目标和要求。');
      }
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
