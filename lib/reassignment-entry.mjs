import {DatabaseSync} from 'node:sqlite';
import {chmodSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {GroupRegistry,databasePath} from './group-registry.mjs';
import {Conversations} from './conversations.mjs';
import {CollaborationObligations} from './collaboration-obligations.mjs';
import {TaskIsolation} from './task-isolation.mjs';
import {ensureConversationParticipants,publicConclusion} from './cross-group.mjs';
import {queueReassignedCrossResult} from './cross-result-reassignment.mjs';
import {readReassignmentPlatform} from './reassignment-platform.mjs';

const table=(store,name)=>!!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name=?",name);
const msg=value=>typeof value==='string'&&/^om_[\w-]+$/.test(value);
const taskId=value=>typeof value==='string'&&/^T-[a-f0-9]{8}$/i.test(value);
const normalized=value=>value.trim().replace(/\s+/g,' ');

async function checkExistingReply({transport,delivery,q,since}){
  const group=typeof transport.forGroup==='function'?transport.forGroup(delivery.remote_chat,since):transport;
  if(typeof group.topicContext!=='function')throw Error('无法核验目标话题已有回执');
  const topic=await group.topicContext(delivery.target_root);
  if(!topic?.available||topic.partial||!Array.isArray(topic.items))throw Error('目标话题历史不完整，不能确认是否已有结果');
  for(const item of topic.items){
    if(!msg(item.id))throw Error('目标话题包含无法核验的消息');
    if(item.id===delivery.remote||item.id===delivery.target_root)continue;
    const sender=item.sender,kind=['app','bot'].includes(sender?.sender_type)?'app':sender?.sender_type;
    const peer=kind==='app'?sender?.open_bot_id:sender?.id;
    if(!['user','app'].includes(kind)||!/^ou_[\w-]+$/.test(peer||''))throw Error('目标话题参与者身份不可核验');
    if(peer!==q.sender)continue;
    let raw;try{raw=await transport.getMessage(item.id);}catch{throw Error('目标话题已有消息暂不可核验');}
    const actualKind=['app','bot'].includes(raw?.sender?.sender_type)?'app':raw?.sender?.sender_type;
    const actual=actualKind==='app'?raw?.sender?.open_bot_id:raw?.sender?.id;
    if(raw?.deleted||raw?.message_id!==item.id||raw.chat_id!==delivery.remote_chat||actual!==peer||actualKind!==kind
      ||![raw.root_id,raw.parent_id].includes(delivery.target_root))throw Error('目标话题已有消息来源不可核验');
    const result=await publicConclusion({getMessage:async()=>raw},{id:item.id,chat:delivery.remote_chat,sender:peer,senderType:kind});
    if(result.partial||!result.text.trim())throw Error('目标话题已有结果不完整，不能确认是否重复');
    if(normalized(result.text)===normalized(q.body))throw Error('目标话题已有相同协作结果，未重复接回');
    throw Error('目标话题已有该参与者的其他答复，需先核对是否仍需接回');
  }
}

// Entry for an explicit local-owner instruction. The independent SQLite lock
// serializes corrections across all group databases without locking active
// tasks while Feishu is read. No platform message or task is replayed here.
export async function reassignByOwner({root,config,transport,message,targetTask,requestId}={}){
  if(!root||!config||!transport||!msg(message)||!taskId(targetTask)
    ||typeof requestId!=='string'||!requestId||requestId.length>200)throw Error('请明确来源消息、目标任务和本人授权记录');
  const registry=new GroupRegistry(root,config);
  // Re-open registry for every check: group membership may change while the
  // platform requests are in flight or the service is restarting.
  const currentEntry=chat=>new GroupRegistry(root,config).get(chat);
  const canAccess=chat=>currentEntry(chat)?.status==='active';
  const sinceFor=chat=>{const entry=currentEntry(chat);return entry?.status==='active'?entry.since:null;};
  const guardPath=join(root,'reassignment-guard.sqlite'),guard=new DatabaseSync(guardPath);
  let locked=false;
  try{
    chmodSync(guardPath,0o600);guard.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');locked=true;
    const scopes=registry.entries().filter(([,entry])=>entry.status==='active')
      .map(([chat])=>({chat,path:databasePath(root,config.chatId,chat),type:'group'}));
    if(config.privateChatId)scopes.push({chat:config.privateChatId,path:join(root,'private','state.sqlite'),type:'p2p'});
    const matches=[],processed=[];
    for(const scope of scopes){
      if(!existsSync(scope.path))continue;
      const store=new Store(scope.path,{readOnly:true});
      try{
        if(table(store,'cross_result_reassignments')){
          const row=store.one('SELECT target_task,job FROM cross_result_reassignments WHERE app=? AND source_message=?',config.appId,message);
          if(row)processed.push({scope,...row});
        }
        if(table(store,'task_result_quarantine')&&table(store,'tasks')){
          const q=store.one('SELECT * FROM task_result_quarantine WHERE app=? AND chat=? AND message=?',config.appId,scope.chat,message);
          if(q&&store.one('SELECT id FROM tasks WHERE id=?',targetTask))matches.push({scope,q});
        }
      }finally{store.close();}
    }
    if(processed.length){
      if(processed.length===1&&processed[0].target_task===targetTask)return {duplicate:true,task:targetTask,job:processed[0].job};
      throw Error('该来源消息已关联其他任务或存在多个回接记录');
    }
    if(matches.length!==1)throw Error('来源隔离记录与目标任务无法唯一对应');
    // Check all active scopes for prior ordinary intake before creating a new
    // correction; its own quarantine notice is not a processed result.
    for(const scope of scopes){
      if(!existsSync(scope.path))continue;
      const store=new Store(scope.path,{readOnly:true});
      try{
        if(table(store,'conversation_messages')&&store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',config.appId,message)
          ||table(store,'collaboration_obligations')&&store.one('SELECT id FROM collaboration_obligations WHERE app=? AND source_message=?',config.appId,message)
          ||table(store,'jobs')&&store.one("SELECT id FROM jobs WHERE json_valid(input) AND json_extract(input,'$.consultationResult.message')=?",message))
          throw Error('该来源消息已有处理记录，需先核对回执');
      }finally{store.close();}
    }
    const {scope,q}=matches[0],c={...config,chatId:scope.chat,chatType:scope.type};
    if(!canAccess(q.source_chat))throw Error('来源协作群未启用，不能回接');
    const store=new Store(scope.path);store.boundOwner=c.owner;
    try{
      const conversations=new Conversations(store,c);ensureConversationParticipants(store);
      const isolation=new TaskIsolation(store,c),obligations=new CollaborationObligations(store,c);
      const task=store.task(targetTask),subject=isolation.subject(task);
      const deliveries=store.all(`SELECT d.* FROM conversation_deliveries d
        JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
        JOIN outbox o ON o.id=d.outbox JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
        WHERE v.app=? AND v.chat=? AND v.task=? AND d.remote_chat=? AND o.state='sent' AND o.remote=d.remote
          AND x.state IN ('open','awaiting_final') AND x.deadline>?
          AND ((d.delivery='cross-group' AND d.peer=?) OR (d.delivery='registered'
            AND EXISTS(SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?)))`,
        c.appId,c.chatId,targetTask,q.source_chat,Date.now(),q.sender,q.sender);
      if(!deliveries.length||!subject)throw Error('目标任务的协作请求或参与者不能唯一核验');
      // Only a request that existed when the result was sent can own it.
      // Verify every candidate through the platform; never use local recency.
      const source=await transport.getMessage(message),sourceTime=Number(source?.create_time);
      if(source?.message_id!==message||source.chat_id!==q.source_chat||source.deleted
        ||!Number.isSafeInteger(sourceTime)||sourceTime<=0)throw Error('来源消息时间不可核验');
      const candidateTimes=[];
      for(const candidate of deliveries){
        const raw=await transport.getMessage(candidate.remote),created=Number(raw?.create_time);
        if(raw?.message_id!==candidate.remote||raw.chat_id!==candidate.remote_chat||raw.deleted
          ||raw.sender?.id!==c.appId||raw.sender?.open_bot_id!==c.botId
          ||!Number.isSafeInteger(created)||created<=0)throw Error('目标协作请求时间不可核验');
        candidateTimes.push({outbox:candidate.outbox,created});
      }
      const eligible=deliveries.filter(d=>candidateTimes.find(x=>x.outbox===d.outbox).created<=sourceTime);
      if(eligible.length!==1)throw Error('来源消息对应的协作请求不能唯一核验');
      const delivery=eligible[0];
      const checked=await readReassignmentPlatform({transport,config:c,record:{...q,target_remote_root:delivery.target_root},invitationId:delivery.remote,
        targetChat:delivery.remote_chat,targetSubject:subject,canAccess,sinceFor});
      const prior=store.all('SELECT body FROM collaboration_obligations WHERE app=? AND chat=? AND task=? AND source_sender=?',
        c.appId,c.chatId,targetTask,q.sender);
      if(prior.some(row=>typeof row.body==='string'&&normalized(row.body)===normalized(checked.conclusion.text)))
        throw Error('目标任务已有相同协作结果，未重复接回');
      await checkExistingReply({transport,delivery,q,since:sinceFor(delivery.remote_chat)});
      return queueReassignedCrossResult({store,service:{config:c,enabled:true,conversations,isolation,obligations}},
        {message,targetTask,targetOutbox:delivery.outbox,event:checked.event,conclusion:checked.conclusion,
          targetHash:checked.targetHash,candidateTimes,authorization:{kind:'local-owner',owner:c.owner,requestId}});
    }finally{store.close();}
  }finally{
    try{if(locked)guard.exec('ROLLBACK');}finally{guard.close();}
  }
}
