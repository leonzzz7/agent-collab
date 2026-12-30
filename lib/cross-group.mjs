import {randomUUID,createHash} from 'node:crypto';
import {decode,EXCHANGE_TTL_MS} from './conversations.mjs';
import {messageContent} from './message-content.mjs';

const hash=text=>createHash('sha256').update(text.trim().replace(/\s+/g,' ')).digest('hex');
const identity=id=>typeof id==='string'&&/^ou_[\w-]+$/.test(id);
const messageId=id=>typeof id==='string'&&/^om_[\w-]+$/.test(id);
const chatId=id=>typeof id==='string'&&/^oc_[\w-]+$/.test(id);
const atomic=(store,fn)=>store.db.isTransaction?fn():store.tx(fn);

export function ensureConversationParticipants(store){
  store.db.exec('CREATE TABLE IF NOT EXISTS conversation_participants(outbox TEXT,peer TEXT,PRIMARY KEY(outbox,peer))');
}

// All link state stays with the source task. The destination has no second
// Codex task and never receives the source task's conversation history.
export function crossCandidates(group,event){
  const {store,service}=group,c=service.config;
  if(event.app!==c.appId||event.chatType==='p2p'||!messageId(event.id)||!identity(event.sender)
    ||!['user','app'].includes(event.senderType)||[c.botId,c.appId].includes(event.sender))return [];
  const roots=[event.root,event.parent,event.id].filter(messageId);
  const rows=store.all(`SELECT d.*,x.state,x.last_sent,x.last_received,x.turn,x.deadline,x.hash,c.task
    FROM conversation_deliveries d JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
    JOIN conversations c ON c.app=d.app AND c.chat=d.chat AND c.root=d.root
    WHERE d.app=? AND d.remote_chat=? AND d.target_root IS NOT NULL
      AND ((d.delivery='cross-group' AND d.peer=?) OR (d.delivery='registered'
        AND EXISTS(SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?)))`,event.app,event.chat,event.sender,event.sender);
  const matched=rows.filter(row=>{
    if(row.delivery==='cross-group'&&row.chat===event.chat)return false;
    if(row.delivery==='registered'&&roots.includes(row.remote))return true;
    if(roots.includes(row.target_root))return true;
    // Feishu may quote a previously returned message as a new native root.
    // Its exact prior intake record identifies the link, never the latest peer.
    return roots.some(id=>store.one(`SELECT id FROM jobs WHERE task=?
      AND json_extract(input,'$.consultationResult.exchange')=?
      AND json_extract(input,'$.consultationResult.chat')=?
      AND json_extract(input,'$.consultationResult.message')=? LIMIT 1`,row.task,row.exchange_id,event.chat,id));
  });
  // A real reply/quote to the sent request is stronger than a shared topic
  // root. Without that evidence, multiple exact source links stay ambiguous.
  const direct=matched.filter(row=>row.delivery==='registered'&&row.remote!==row.target_root&&roots.includes(row.remote));
  return direct.length?direct:matched;
}

export async function publicConclusion(transport,event){
  if(!transport.getMessage)return {text:decode(event.text||'').body.slice(0,8000),partial:(event.text||'').length>8000};
  const raw=await transport.getMessage(event.id),sender=raw.sender;
  const actual=['app','bot'].includes(sender?.sender_type)?sender?.open_bot_id:sender?.id;
  if(raw.chat_id!==event.chat||raw.message_id!==event.id||raw.deleted||actual!==event.sender
    ||(event.senderType==='app'?!['app','bot'].includes(sender?.sender_type):sender?.sender_type!=='user'))throw Error('跨群结果的原消息或发送者不匹配');
  let body;try{body=JSON.parse(raw.body?.content||'{}');}catch{throw Error('跨群结果正文不可读');}
  let projected;
  if(raw.msg_type==='interactive'){
    const elements=body.body?.elements||body.elements||[];
    const clean=value=>{
      if(Array.isArray(value))return value.map(clean).filter(x=>x!=null);
      if(!value||typeof value!=='object')return value;
      if(['collapsible_panel','action','button','select_static','select_person','input','date_picker','picker_time','picker_datetime'].includes(value.tag))return null;
      return Object.fromEntries(Object.entries(value).filter(([key])=>['tag','text','content','fields','columns','elements','img_key','image_key'].includes(key)).map(([key,item])=>[key,clean(item)]));
    };
    const main=clean(elements);
    if(!main.length)throw Error('跨群结果缺少可见主正文');
    projected=messageContent('interactive',{elements:main},raw.mentions);
  }else projected=messageContent(raw.msg_type,body,raw.mentions);
  if(!projected.text.trim())throw Error('跨群结果缺少可见主正文');
  const parsed=decode(projected.text),text=parsed.body.slice(0,8000);
  return {text,partial:projected.partial||parsed.body.length>8000};
}

export function acceptCrossResult(group,link,event,conclusion){
  const {store,service}=group,c=service.config;
  return atomic(store,()=>{
    const row=store.one(`SELECT d.*,x.state,x.last_sent,x.turn,x.deadline FROM conversation_deliveries d
      JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id WHERE d.outbox=?`,link.outbox);
    const route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,link.root);
    const registered=row?.delivery==='registered';
    const participant=registered?!!store.one('SELECT peer FROM conversation_participants WHERE outbox=? AND peer=?',row.outbox,event.sender):row?.peer===event.sender;
    if(!row||route?.task!==link.task||row.app!==event.app||row.chat!==c.chatId||!participant
      ||row.remote_chat!==event.chat||!['cross-group','registered'].includes(row.delivery))return {ignored:'cross-link-mismatch'};
    if(registered&&!crossCandidates(group,event).some(candidate=>candidate.outbox===row.outbox))return {ignored:'cross-link-mismatch'};
    const task=store.task(link.task);
    if(!service.enabled||task.owner!==c.owner)return {blocked:task.state};
    const protectedState=['paused','cancelled','failed','uncertain'].includes(task.state)?task.state:null;
    if(protectedState&&(!registered||task.state==='cancelled'))return {blocked:task.state};
    const existing=store.one('SELECT root FROM conversation_messages WHERE app=? AND id=?',c.appId,event.id);
    if(existing)return existing.root===row.root?{duplicate:true}:{ignored:'message-bound-to-another-source'};
    if(!['open','awaiting_final'].includes(row.state)||row.deadline<=Date.now())return {ignored:'cross-link-ended'};
    const wire=decode(event.text||'');
    if(!registered&&wire.invalid)return {ignored:'invalid-envelope'};
    if(!registered&&wire.envelope&&(wire.envelope.exchange!==row.exchange_id||wire.envelope.to!==c.botId
      ||wire.envelope.inReplyTo!==row.last_sent||wire.envelope.turn<=row.turn
      ||!['reply','close'].includes(wire.envelope.kind)))return {ignored:'unmatched-cross-reply'};
    const isolated=service.isolation?.quarantine(task,row,event,conclusion);
    if(isolated)return isolated;
    const recent=store.all(`SELECT body FROM conversation_messages WHERE app=? AND chat=? AND root=? AND sender=? AND created>?
      AND id IN (SELECT json_extract(input,'$.consultationResult.message') FROM jobs WHERE task=? AND json_extract(input,'$.consultationResult.exchange')=?)`,
      c.appId,c.chatId,row.root,event.sender,Date.now()-600000,task.id,row.exchange_id);
    if(recent.some(x=>hash(x.body)===hash(conclusion.text)))return {ignored:'duplicate-cross-result'};
    if(recent.length>=8)return {ignored:'cross-result-budget'};
    const result={chat:event.chat,root:row.target_root,message:event.id,sender:event.sender,
      text:conclusion.text,exchange:row.exchange_id,partial:!!conclusion.partial};
    const synthetic={app:c.appId,chat:c.chatId,id:event.id,root:row.root,parent:null,
      sender:event.sender,senderType:event.senderType,source:'cross-group-result',sourceChat:event.chat,
      sourceChatType:'group',mentioned:false,created:event.created,text:conclusion.text};
    service.conversations.record(synthetic,row.root,conclusion.text);
    const input={event:synthetic,replyRoot:row.root,exchange:null,terminal:true,notice:false,consultationResult:result};
    store.queue(task.id,'conversation',input);
    service.obligations?.accept(task,input);
    const final=!registered&&wire.envelope&&(!wire.envelope.expectsReply||wire.envelope.kind==='close');
    store.run('UPDATE exchanges SET last_received=?,state=? WHERE app=? AND chat=? AND id=?',event.id,final?'closed':row.state,c.appId,c.chatId,row.exchange_id);
    return protectedState?{saved:true,blocked:protectedState,task:task.id,crossGroup:true}
      :{queued:true,task:task.id,crossGroup:true};
  });
}

export function cancelCrossGroup(group,targetChat){
  const {store,service}=group;
  const abort=[];
  const count=store.tx(()=>{
    // A reassigned result is copied to the receiving task before its first
    // read-only turn. On source removal erase only copies that have not been
    // delivered to the owner; an already sent result remains task history.
    if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='cross_result_reassignments'")){
      const rows=store.all('SELECT * FROM cross_result_reassignments WHERE app=? AND source_chat=?',service.config.appId,targetChat);
      for(const row of rows){
        const job=store.one('SELECT id,task,state FROM jobs WHERE id=? AND task=?',row.job,row.target_task);
        if(!job)continue;
        const outputs=store.all(`SELECT o.*,m.key AS reassignment_key FROM outbox o JOIN meta m
          ON m.key='reassignment:delivery:'||o.id OR m.key='reassignment:diagnostic:'||o.id
          WHERE m.value=?`,row.job);
        const delivered=outputs.some(out=>out.reassignment_key==='reassignment:delivery:'+out.id
          &&out.state==='sent'&&messageId(out.remote)&&out.owner_report===1
          &&out.chat===service.config.chatId&&out.root===row.target_root);
        if(delivered){
          // Keep the owner-visible delivered summary, not the source group's
          // full message or the original model input after that group leaves.
          store.run("UPDATE jobs SET input='{}',progress=NULL WHERE id=? AND task=?",job.id,row.target_task);
          store.run('DELETE FROM conversation_messages WHERE app=? AND chat=? AND root=? AND id=?',
            service.config.appId,service.config.chatId,row.target_root,row.source_message);
          if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_obligations'"))
            store.run(`UPDATE collaboration_obligations SET body='',state='settled',resolved_at=COALESCE(resolved_at,?)
              WHERE app=? AND chat=? AND task=? AND source_chat=? AND source_message=?`,
            Date.now(),service.config.appId,service.config.chatId,row.target_task,targetChat,row.source_message);
          continue;
        }
        if(job.state==='running')abort.push({task:job.task,job:job.id});
        store.run("UPDATE jobs SET state='cancelled',input='{}',progress=NULL,error='协作来源群已停用，未交回结果已清理' WHERE id=? AND task=?",job.id,row.target_task);
        store.run('DELETE FROM conversation_messages WHERE app=? AND chat=? AND root=? AND id=?',
          service.config.appId,service.config.chatId,row.target_root,row.source_message);
        if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_obligations'"))
          store.run(`UPDATE collaboration_obligations SET state='cancelled',body='',outputs='[]',resolution=NULL,
            reason='协作来源群已停用',resolved_at=? WHERE app=? AND chat=? AND task=? AND source_chat=? AND source_message=?`,
          Date.now(),service.config.appId,service.config.chatId,row.target_task,targetChat,row.source_message);
        for(const out of outputs){
          if(!['pending','failed','uncertain'].includes(out.state))continue;
          const uncertain=out.state==='uncertain'||out.attempts>0||service.sendingOutbox===out.id;
          store.run("UPDATE outbox SET state=?,body='',presentation=NULL,reply_quote=NULL,error='协作来源群已停用，未交回结果已清理' WHERE id=? AND state IN ('pending','failed','uncertain')",
            uncertain?'uncertain':'cancelled',out.id);
          store.run('DELETE FROM meta WHERE key=?','outbox:presentation:'+out.id);
        }
        store.run('DELETE FROM meta WHERE key IN (?,?,?)','reassignment:retry:'+row.job,'reassignment:attempt:'+row.job,'reassignment:diagnostic-job:'+row.job);
      }
    }
    if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='task_result_quarantine'"))
      store.run("UPDATE task_result_quarantine SET body='' WHERE source_chat=?",targetChat);
    const links=store.all("SELECT outbox,app,chat,exchange_id FROM conversation_deliveries WHERE delivery IN ('cross-group','registered') AND remote_chat=?",targetChat);
    for(const link of links){
      store.run("UPDATE exchanges SET state='closed' WHERE app=? AND chat=? AND id=?",link.app,link.chat,link.exchange_id);
      store.run("UPDATE outbox SET state='cancelled',body='',error='目标群已停用，未继续跨群咨询' WHERE id=? AND state IN ('pending','failed')",link.outbox);
    }
    if(store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='collaboration_obligations'")){
      const c=service.config;
      const pending=store.all("SELECT id,outputs FROM collaboration_obligations WHERE app=? AND chat=? AND source_chat=? AND state<>'settled'",c.appId,c.chatId,targetChat);
      for(const row of pending){
        let outputs;try{outputs=JSON.parse(row.outputs);}catch{outputs=[];}
        for(const out of Array.isArray(outputs)?outputs:[])if(typeof out==='string'){
          store.run("UPDATE outbox SET state='cancelled',body='',error='目标群已停用，未发送相关结果' WHERE id=? AND state IN ('pending','failed')",out);
        }
        store.run("UPDATE collaboration_obligations SET state='cancelled',body='',resolution='' WHERE id=?",row.id);
      }
    }
    // Already returned minimal results belong to their original tasks. No
    // destination-group history or untransferred body survives this cleanup.
    return links.length;
  });
  // The task lock ensures this controller belongs to the just-cancelled job.
  // This happens before yielding, so a subsequent job cannot be interrupted.
  for(const item of abort){
    if(store.one('SELECT state FROM jobs WHERE id=? AND task=?',item.job,item.task)?.state==='cancelled')
      service.active?.get(item.task)?.abort();
  }
  return count;
}

// Caller verifies the source task instruction, request sender, actual mentions
// and current target membership on the platform. This only records an already
// sent ordinary message; it never sends it again or revives protected work.
export function backfillRegistered(group,{sourceTask,sourceRoot,targetChat,targetRoot,peers,remoteRequest}){
  const {store,service}=group,c=service.config;
  if(!messageId(sourceRoot)||!chatId(targetChat)||!messageId(targetRoot)||!messageId(remoteRequest)
    ||!Array.isArray(peers)||!peers.length||peers.length>8||!peers.every(peer=>identity(peer)&&peer!==c.botId)
    ||new Set(peers).size!==peers.length)throw Error('普通协作登记需要明确的平台消息和已核验参与者');
  const task=store.task(sourceTask),route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,sourceRoot);
  if(route?.task!==task.id||task.owner!==c.owner||task.state==='cancelled'
    ||store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+task.id))throw Error('普通协作的原任务不可关联');
  const existing=store.one("SELECT * FROM conversation_deliveries WHERE app=? AND delivery='registered' AND remote_chat=? AND remote=?",c.appId,targetChat,remoteRequest);
  if(existing){
    const participants=store.all('SELECT peer FROM conversation_participants WHERE outbox=? ORDER BY peer',existing.outbox).map(row=>row.peer);
    if(existing.chat!==c.chatId||existing.root!==sourceRoot||existing.target_root!==targetRoot
      ||JSON.stringify(participants)!==JSON.stringify([...peers].sort()))throw Error('该消息已登记到其他原任务或参与者');
    return existing;
  }
  return atomic(store,()=>{
    const exchange=randomUUID(),out=randomUUID(),request='registered:'+remoteRequest;
    store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',c.appId,c.chatId,sourceRoot,exchange,peers[0],'open',request,null,0,Date.now()+EXCHANGE_TTL_MS,hash(request));
    store.run("INSERT INTO outbox(id,chat,root,body,state,remote) VALUES(?,?,?,'','sent',?)",out,targetChat,targetRoot,remoteRequest);
    store.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,'registered',?,?,?)",c.appId,out,c.chatId,sourceRoot,exchange,peers[0],remoteRequest,targetChat,targetRoot);
    for(const peer of peers)store.run('INSERT INTO conversation_participants VALUES(?,?)',out,peer);
    return store.one('SELECT * FROM conversation_deliveries WHERE outbox=?',out);
  });
}

export function backfillCrossLink(group,{sourceTask,sourceRoot,targetChat,targetRoot,peer,remoteRequest}){
  const {store,service}=group,c=service.config;
  if(!messageId(sourceRoot)||!messageId(targetRoot)||!messageId(remoteRequest)||!identity(peer))throw Error('旧咨询需要明确且合法的平台消息关联');
  const task=store.task(sourceTask),route=store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,sourceRoot);
  if(route?.task!==task.id||task.owner!==c.owner||['paused','cancelled','failed','uncertain','waiting_approval'].includes(task.state)
    ||store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+task.id))throw Error('旧咨询的原任务不可关联');
  const existing=store.one("SELECT * FROM conversation_deliveries WHERE app=? AND chat=? AND root=? AND delivery='cross-group' AND remote_chat=? AND target_root=? AND peer=?",c.appId,c.chatId,sourceRoot,targetChat,targetRoot,peer);
  if(existing){if(existing.remote!==remoteRequest)throw Error('旧咨询已绑定到另一请求');return existing;}
  return store.tx(()=>{
    const exchange=randomUUID(),out=randomUUID(),request='backfill:'+remoteRequest;
    store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',c.appId,c.chatId,sourceRoot,exchange,peer,'open',request,null,0,Date.now()+EXCHANGE_TTL_MS,hash('explicit-backfill:'+remoteRequest));
    // A receipt of an existing request, not another send. It is never pending.
    store.run("INSERT INTO outbox(id,chat,root,body,state,remote) VALUES(?,?,?,'','sent',?)",out,targetChat,targetRoot,remoteRequest);
    store.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,'cross-group',?,?,?)",c.appId,out,c.chatId,sourceRoot,exchange,peer,remoteRequest,targetChat,targetRoot);
    return store.one('SELECT * FROM conversation_deliveries WHERE outbox=?',out);
  });
}
