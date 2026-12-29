const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);
const messageId=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);

function ensure(store){
  store.db.exec(`CREATE TABLE IF NOT EXISTS awareness_barrier_reports(
    app TEXT NOT NULL,chat TEXT NOT NULL,message TEXT NOT NULL,task TEXT NOT NULL,root TEXT NOT NULL,
    owner TEXT NOT NULL,outbox TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,
    PRIMARY KEY(app,chat,message,task));`);
}
async function ownerPresent(transport,config){
  try{return typeof transport.ownerMember==='function'&&await transport.ownerMember(config.chatId,config.owner)===true;}
  catch{return false;}
}

// An expired, precisely registered consultation must not silently release a
// saved stage. Report the impediment in its original topic, without copying
// the original message body or granting any new authority.
export async function flushBlockedBarriers({store,config,transport}={}){
  if(!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake_barriers'"))return {queued:0};
  ensure(store);
  const rows=store.all(`SELECT b.* FROM awareness_intake_barriers b WHERE b.app=? AND b.chat=? AND b.state='blocked'
    AND NOT EXISTS(SELECT 1 FROM awareness_barrier_reports r WHERE r.app=b.app AND r.chat=b.chat AND r.message=b.message AND r.task=b.task)
    ORDER BY b.created LIMIT 20`,config.appId,config.chatId);
  if(!rows.length||!await ownerPresent(transport,config))return {queued:0};
  let queued=0;
  for(const candidate of rows)atomic(store,()=>{
    const row=store.one("SELECT * FROM awareness_intake_barriers WHERE app=? AND chat=? AND message=? AND task=? AND state='blocked'",
      config.appId,config.chatId,candidate.message,candidate.task);
    if(!row||!messageId(row.root)||!messageId(row.message))return;
    const task=store.task(row.task),route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',config.appId,config.chatId,row.root);
    if(task.owner!==config.owner||route?.task!==task.id||['paused','cancelled','uncertain','failed'].includes(task.state))return;
    const body=`关联的协作反馈暂未能核实，相关续阶段已暂缓。\n\n来源消息：${row.message}\n\n建议：请在本话题补充所需信息，或明确说明如何继续。我会先核对已完成的操作。`;
    const out=store.send(config.chatId,row.root,body);store.run('UPDATE outbox SET owner_report=1 WHERE id=?',out);
    store.run('INSERT INTO awareness_barrier_reports VALUES(?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,row.message,row.task,row.root,config.owner,out,'queued',Date.now());
    queued++;
  });
  return {queued};
}

export async function verifyBarrierReport({store,config,transport,out}={}){
  if(!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_barrier_reports'"))return {applicable:false};
  const report=store.one('SELECT * FROM awareness_barrier_reports WHERE app=? AND chat=? AND outbox=?',config.appId,config.chatId,out?.id);
  if(!report)return {applicable:false};
  const stale={applicable:true,status:'stale'},retry={applicable:true,status:'retry'};
  const row=store.one("SELECT * FROM awareness_intake_barriers WHERE app=? AND chat=? AND message=? AND task=? AND state='blocked'",report.app,report.chat,report.message,report.task);
  const task=store.task(report.task),route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',report.app,report.chat,report.root);
  if(!row||row.root!==report.root||report.owner!==config.owner||task.owner!==config.owner||route?.task!==task.id
    ||['paused','cancelled','uncertain','failed'].includes(task.state)||out.chat!==report.chat||out.root!==report.root
    ||out.state!=='pending'||out.attempts!==0||out.owner_report!==1||report.state!=='queued')return stale;
  if(!await ownerPresent(transport,config))return retry;
  const current=store.one('SELECT state,attempts,body FROM outbox WHERE id=?',out.id);
  const barrier=store.one('SELECT state FROM awareness_intake_barriers WHERE app=? AND chat=? AND message=? AND task=?',report.app,report.chat,report.message,report.task);
  return current?.state==='pending'&&current.attempts===0&&current.body===out.body&&barrier?.state==='blocked'
    ?{applicable:true,status:'ok'}:stale;
}
