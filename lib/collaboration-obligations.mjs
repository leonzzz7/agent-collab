import {createHash} from 'node:crypto';
import {decode} from './conversations.mjs';
import {verifyReassignedLink} from './cross-result-reassignment.mjs';

const message=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const chat=x=>typeof x==='string'&&/^oc_[\w-]+$/.test(x);
const identity=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const bodyLimit=12000;

// This ledger records an obligation to assess/reply, never permission to act.
// It neither queues work nor changes task state, and delivery failures remain
// delivery obligations rather than another execution of the original task.
export class CollaborationObligations {
  constructor(store,config){
    this.s=store;this.c=config;
    store.db.exec(`CREATE TABLE IF NOT EXISTS collaboration_obligations(
      id TEXT PRIMARY KEY,app TEXT NOT NULL,chat TEXT NOT NULL,task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      root TEXT NOT NULL,source_kind TEXT NOT NULL,source_chat TEXT NOT NULL,source_root TEXT NOT NULL,
      source_message TEXT NOT NULL,source_sender TEXT NOT NULL,body TEXT NOT NULL,partial INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','pendingDelivery','settled','cancelled')),
      outputs TEXT NOT NULL DEFAULT '[]',resolution TEXT,reason TEXT,created INTEGER NOT NULL,resolved_at INTEGER,
      UNIQUE(app,chat,source_chat,source_message));
      CREATE INDEX IF NOT EXISTS collaboration_obligations_task ON collaboration_obligations(app,chat,task,state);`);
  }
  atomic(fn){return this.s.db.isTransaction?fn():this.s.tx(fn);}
  current(task){
    const current=task?.id?this.s.one('SELECT * FROM tasks WHERE id=?',task.id):null;
    if(!current||!identity(this.c.owner)||current.owner!==this.c.owner||task.owner!==current.owner)throw Error('协作事项的本人或任务绑定不匹配');
    return current;
  }
  source(task,input){
    const e=input?.event,c=this.c,root=input?.replyRoot;
    if(!e||e.app!==c.appId||e.chat!==c.chatId||!message(root)||!message(e.id)||!identity(e.sender)
      ||[c.owner,c.botId,c.appId].includes(e.sender)||typeof e.text!=='string')return null;
    const route=this.s.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,root)
      ||this.s.one('SELECT task FROM task_threads WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,root);
    const recorded=this.s.one('SELECT * FROM conversation_messages WHERE app=? AND chat=? AND id=?',c.appId,c.chatId,e.id);
    if(route?.task!==task.id||!recorded||recorded.root!==root||recorded.sender!==e.sender
      ||recorded.sender_type!==e.senderType||recorded.body!==e.text)return null;
    const result=input.consultationResult;
    if(result){
      if(input.notice||e.source!=='cross-group-result'||e.sourceChatType!=='group'||e.sourceChat!==result.chat
        ||!chat(result.chat)||!message(result.root)||result.message!==e.id||result.sender!==e.sender
        ||result.text!==e.text||!['user','app'].includes(e.senderType))return null;
      const participants=!!this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_participants'");
      const audience=participants?" OR (d.delivery='registered' AND EXISTS(SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?))":'';
      const link=this.s.one(`SELECT d.outbox FROM conversation_deliveries d
        JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
        JOIN outbox o ON o.id=d.outbox
        WHERE d.app=? AND d.chat=? AND d.root=? AND x.root=d.root AND x.peer=d.peer
          AND d.delivery IN ('cross-group','registered') AND d.remote_chat=? AND d.target_root=? AND d.exchange_id=?
          AND ((d.delivery='cross-group' AND d.peer=?)${audience})
          AND d.remote IS NOT NULL AND o.state='sent' AND o.remote=d.remote`,
        c.appId,c.chatId,root,result.chat,result.root,result.exchange,e.sender,...(participants?[e.sender]:[]));
      if(!link&&!verifyReassignedLink(this.s,c,task,input))return null;
      return {kind:'consultation-result',chat:result.chat,root:result.root,message:e.id,sender:e.sender,
        text:e.text,partial:result.partial===true||e.contentPartial===true};
    }
    const parsed=decode(e.text);
    if(input.notice!==true||input.terminal||input.exchange||input.referenceOnly||e.senderType!=='app'||e.mentioned!==true
      ||c.chatType==='p2p'||e.chatType==='p2p'||e.privateReply||e.sourceChat||e.sourceChatType
      ||![undefined,'platform-event','platform-history'].includes(e.source)||parsed.envelope||parsed.invalid)return null;
    return {kind:'notice',chat:c.chatId,root,message:e.id,sender:e.sender,text:e.text,
      partial:e.contentPartial===true||!e.text.trim()&&!!e.attachments?.length};
  }
  accept(task,input){
    return this.atomic(()=>{
      const current=this.current(task);
      if(current.state==='cancelled')return null;
      const source=this.source(current,input);if(!source)return null;
      const id=createHash('sha256').update(JSON.stringify([this.c.appId,this.c.chatId,source.chat,source.message])).digest('hex');
      const old=this.s.one('SELECT task FROM collaboration_obligations WHERE id=?',id);
      if(old)return old.task===current.id?source.message:null;
      this.s.run(`INSERT INTO collaboration_obligations(id,app,chat,task,root,source_kind,source_chat,source_root,
        source_message,source_sender,body,partial,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id,this.c.appId,this.c.chatId,current.id,input.replyRoot,source.kind,source.chat,source.root,
        source.message,source.sender,source.text.slice(0,bodyLimit),source.partial||source.text.length>bodyLimit?1:0,Date.now());
      return source.message;
    });
  }
  pending(task){
    const current=this.current(task);
    if(current.state==='cancelled'){
      this.s.run("UPDATE collaboration_obligations SET state='cancelled',resolved_at=? WHERE app=? AND chat=? AND task=? AND state IN ('pending','pendingDelivery')",Date.now(),this.c.appId,this.c.chatId,current.id);
      return [];
    }
    if(current.state==='paused')return [];
    return this.s.all(`SELECT source_message AS message,source_chat AS chat,source_root AS root,source_sender AS sender,
      body AS text,partial FROM collaboration_obligations WHERE app=? AND chat=? AND task=? AND state='pending' ORDER BY created,rowid`,
      this.c.appId,this.c.chatId,current.id).map(row=>({...row,partial:row.partial===1}));
  }
  covered(task,ids){
    const current=this.current(task);
    if(!Array.isArray(ids)||ids.length>50||!ids.every(message))throw Error('协作事项来源列表无效');
    const unique=[...new Set(ids)];if(!unique.length)return {current,rows:[]};
    const rows=this.s.all(`SELECT * FROM collaboration_obligations WHERE app=? AND chat=? AND task=? AND source_message IN (${unique.map(()=>'?').join(',')})`,
      this.c.appId,this.c.chatId,current.id,...unique);
    if(rows.length!==unique.length)throw Error('协作事项不属于当前任务或来源尚未核验');
    return {current,rows};
  }
  outputMatches(row,out){
    if(!out||typeof out.body!=='string'||!out.body.trim()||out.body.includes('\n[agent-collab:v1]'))return false;
    const directed=out.reply_to!=null||out.reply_peer!=null||out.reply_quote!=null;
    if(directed&&(out.reply_to!==row.source_message||out.reply_peer!==row.source_sender))return false;
    if(out.receive_id_type==='open_id')return out.owner_report===1&&out.chat===this.c.owner;
    if(out.receive_id_type!==undefined&&out.receive_id_type!=='chat_id')return false;
    if(out.chat===this.c.chatId&&out.root===row.root)return true;
    return row.source_kind==='consultation-result'&&out.chat===row.source_chat&&out.root===row.source_root
      &&out.reply_to===row.source_message&&out.reply_peer===row.source_sender;
  }
  bindOutputs(task,coveredIds,outboxes){
    return this.atomic(()=>{
      const {current,rows}=this.covered(task,coveredIds);
      if(!rows.length)return [];
      if(['paused','cancelled'].includes(current.state))return [];
      if(!Array.isArray(outboxes)||!outboxes.length||outboxes.length>50
        ||!outboxes.every(id=>typeof id==='string'&&id.length>0&&id.length<=100))throw Error('协作事项缺少可核验的结果投递');
      const ids=[...new Set(outboxes)].sort(),outputs=ids.map(id=>this.s.one('SELECT * FROM outbox WHERE id=?',id));
      for(const row of rows){
        if(!outputs.every(out=>this.outputMatches(row,out)))throw Error('协作事项投递不属于原任务或已核验来源');
        if(row.state!=='pending'&&JSON.stringify(JSON.parse(row.outputs).sort())!==JSON.stringify(ids))throw Error('协作事项已绑定结果，不能替换投递或重复发起');
      }
      for(const row of rows)if(row.state==='pending')this.s.run("UPDATE collaboration_obligations SET state='pendingDelivery',outputs=?,resolution='delivered',reason=NULL WHERE id=?",JSON.stringify(ids),row.id);
      return rows.map(row=>({message:row.source_message,outputs:ids,state:row.state==='pending'?'pendingDelivery':row.state}));
    });
  }
  // Only the caller's verified no-new-information classification may use this
  // path. It records that decision without manufacturing a reply or a grant.
  resolveSilent(task,ids,reason){
    if(typeof reason!=='string'||!reason.trim()||reason.length>2000)throw Error('静默结论必须简明且不超过2000字');
    return this.atomic(()=>{
      const {current,rows}=this.covered(task,ids);
      if(['paused','cancelled'].includes(current.state))return 0;
      if(rows.some(row=>row.state==='pendingDelivery'))throw Error('已绑定的协作结果仍须核对投递，不能改为静默完成');
      let resolved=0;
      for(const row of rows)if(row.state==='pending'){
        this.s.run("UPDATE collaboration_obligations SET state='settled',resolution='silent',reason=?,resolved_at=? WHERE id=?",reason.trim(),Date.now(),row.id);resolved++;
      }
      return resolved;
    });
  }
  settle(){
    return this.atomic(()=>{
      const result={settled:0,pendingDelivery:0,cancelled:0};
      const rows=this.s.all(`SELECT o.*,t.state AS task_state,t.owner AS task_owner FROM collaboration_obligations o
        JOIN tasks t ON t.id=o.task WHERE o.app=? AND o.chat=? AND o.state IN ('pending','pendingDelivery')`,this.c.appId,this.c.chatId);
      for(const row of rows){
        if(row.task_state==='cancelled'){
          this.s.run("UPDATE collaboration_obligations SET state='cancelled',resolved_at=? WHERE id=?",Date.now(),row.id);result.cancelled++;continue;
        }
        if(row.state!=='pendingDelivery')continue;
        if(row.task_state==='paused'||row.task_owner!==this.c.owner){result.pendingDelivery++;continue;}
        const ids=JSON.parse(row.outputs);
        if(ids.length&&ids.every(id=>this.s.one('SELECT state FROM outbox WHERE id=?',id)?.state==='sent')){
          this.s.run("UPDATE collaboration_obligations SET state='settled',resolved_at=? WHERE id=?",Date.now(),row.id);result.settled++;
        }else result.pendingDelivery++;
      }
      return result;
    });
  }
}
