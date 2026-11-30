import {createHash} from 'node:crypto';
const hash=value=>createHash('sha256').update(value).digest('hex');
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);

// The legacy ledger is retained for audit. The bridge no longer creates
// approval grants, private confirmation requests or confirmation-driven tasks.
export class OwnerConfirmations {
 constructor(s,c){
  this.s=s;this.c=c;
  s.db.exec(`CREATE TABLE IF NOT EXISTS owner_confirmations(id TEXT PRIMARY KEY,task TEXT NOT NULL,root TEXT NOT NULL,owner TEXT NOT NULL,scope TEXT NOT NULL,digest TEXT NOT NULL,state TEXT NOT NULL,outbox TEXT NOT NULL,answer TEXT,created INTEGER NOT NULL,exchange_id TEXT,mode TEXT NOT NULL DEFAULT 'conversation',dm_chat TEXT);`);
  this.retirePending();
 }
 request(){return null;}
 receive(e){
  if(typeof e?.text==='string'&&/^\/(?:confirm|reject)\s+A-\S*/.test(e.text.trim()))return {ignored:'confirmation-retired'};
  return null;
 }
 block(task,input,kind){
  const root=input?.replyRoot;
  if(!/^oc_[\w-]+$/.test(this.c.chatId||'')||!/^om_[\w-]+$/.test(root||'')
    ||!/^T-[\w-]+$/.test(task?.id||'')||!this.s.one('SELECT id FROM tasks WHERE id=?',task.id))return null;
  kind=kind==='review'?'review':'native';
  const source=typeof input?.event?.id==='string'?input.event.id:root;
  const key='executor-blocked-notice:'+hash(JSON.stringify([this.c.appId,this.c.chatId,task.id,root,kind,source]));
  return atomic(this.s,()=>{
   const old=this.s.one('SELECT value FROM meta WHERE key=?',key);if(old)return old.value;
   const reason=kind==='review'?'执行器的自动风险审核拒绝了这项操作':'执行器未允许这项操作';
   const out=this.s.send(this.c.chatId,root,`任务 ${task.id} 受阻：${reason}，未授予额外权限，也未自动重试。请在本机核对执行权限或调整任务范围后，在本话题提供新的具体指令。`);
   this.s.run('INSERT INTO meta VALUES(?,?)',key,out);return out;
  });
 }
 reviewed(task,input){this.block(task,input,'review');return null;}
 async native(task,input){this.block(task,input,'native');return {decision:'decline'};}
 delivered(){}
 retirePending(){
  return atomic(this.s,()=>{
   const rows=this.s.all('SELECT * FROM owner_confirmations');
   const pending=rows.filter(row=>row.state==='pending'),known=new Map(rows.map(row=>[row.id,row]));
   const owners=new Set(rows.map(row=>row.owner));
   const counts={retired:0,cancelledDeliveries:0,failedTasks:0,cancelledJobs:0};
   const cancel=(id,confirmation=null)=>{
    if(typeof id!=='string')return;
    const out=this.s.one('SELECT id,chat,root,state,receive_id_type FROM outbox WHERE id=?',id);
    if(!out||!['pending','failed'].includes(out.state))return;
    if(confirmation&&id!==confirmation.outbox
      &&!(out.receive_id_type==='open_id'&&out.chat===confirmation.owner)
      &&!(out.chat===this.c.chatId&&out.root===confirmation.root))return;
    counts.cancelledDeliveries+=Number(this.s.run("UPDATE outbox SET state='cancelled',error='旧版私聊确认已停用，未执行或授予权限' WHERE id=? AND state IN ('pending','failed')",id).changes);
   };
   // Resolve ledger references rather than guessing from message wording.
   // Sent rows and resolved confirmation records remain historical evidence.
   for(const row of rows)cancel(row.outbox,row);
   const references=this.s.all("SELECT key,value FROM meta WHERE key LIKE 'owner-approval-notice:%' OR key LIKE 'owner-decision-refresh:%' OR key LIKE 'owner-report:%'");
   for(const reference of references){
    if(reference.key.startsWith('owner-decision-refresh:')){
     const out=this.s.one('SELECT chat,receive_id_type FROM outbox WHERE id=?',reference.value);
     if(out?.receive_id_type==='open_id'&&owners.has(out.chat))cancel(reference.value);
     continue;
    }
    let receipt;try{receipt=JSON.parse(reference.value);}catch{continue;}
    const row=known.get(receipt?.confirmation);if(row)cancel(receipt.outbox,row);
   }
   const now=String(Date.now()),tasks=[...new Set(pending.map(row=>row.task))];
   const mark=id=>this.s.run('INSERT OR IGNORE INTO meta VALUES(?,?)','job:confirmation-retired:'+id,now);
   for(const task of tasks){
    const jobs=this.s.all("SELECT id,state,input,kind FROM jobs WHERE task=? AND state IN ('running','uncertain','waiting_approval','pending')",task);
    for(const job of jobs){
     let input;try{input=JSON.parse(job.input);}catch{input={};}
     const cancelled=job.state==='waiting_approval'||job.state==='pending'&&!input.consultationResult
       &&(job.kind==='execute'||input.continuationOf!=null||input.event?.source==='owner-confirmation');
     if(cancelled||['running','uncertain'].includes(job.state))mark(job.id);
     if(cancelled)counts.cancelledJobs+=Number(this.s.run("UPDATE jobs SET state='cancelled',error='旧版私聊确认已停用，未继续旧执行' WHERE id=?",job.id).changes);
     else if(job.state==='uncertain')this.s.run("UPDATE jobs SET state='failed',error='旧权限事项未获准，私聊确认流程已停用，未自动恢复' WHERE id=?",job.id);
    }
    const current=this.s.one('SELECT state FROM tasks WHERE id=?',task);
    if(['waiting_approval','uncertain'].includes(current?.state)){
     counts.failedTasks+=Number(this.s.run("UPDATE tasks SET state='failed' WHERE id=?",task).changes);
     this.s.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value','task:failed-at:'+task,now);
    }
   }
   // Already resolved approvals can also have a delayed, explicitly derived
   // continuation. Retire that exact derivation without cancelling normal input.
   for(const job of this.s.all("SELECT id,input FROM jobs WHERE state='pending' AND kind='conversation'")){
    let input;try{input=JSON.parse(job.input);}catch{continue;}
    if(input.consultationResult||input.event?.source!=='owner-confirmation'||!known.has(input.event?.ownerConfirmation?.id))continue;
    mark(job.id);counts.cancelledJobs+=Number(this.s.run("UPDATE jobs SET state='cancelled',error='旧版确认派生工作已停用，未自动恢复' WHERE id=?",job.id).changes);
   }
   counts.retired=Number(this.s.run("UPDATE owner_confirmations SET state='retired' WHERE state='pending'").changes);
   this.s.run("DELETE FROM meta WHERE key LIKE 'task:owner-decision:%'");
   return counts;
  });
 }
 interruptNative(){return this.retirePending();}
}
