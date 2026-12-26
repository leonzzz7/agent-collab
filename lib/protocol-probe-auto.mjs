import {decode} from './conversations.mjs';
import {verifyProtocolCardEvidence} from './protocol-cards.mjs';
const recoveryAttempts=new WeakMap();
const recoveryIntervalMs=5*60*1000;

// A completed callback may verify a reserved probe, without sending anything.
export async function verifyCompletedProbe({store,config,transport,job,task}){
  try{
    const jobId=typeof job==='string'?job:job?.id;
    const taskId=typeof task==='string'?task:task?.id;
    if(!store||!config||config.chatType==='p2p'||typeof transport?.getMessage!=='function'
      ||typeof jobId!=='string'||!/^T-[a-f0-9]{8}$/i.test(taskId||''))return null;
    const row=store.one('SELECT id,task,kind,state,input FROM jobs WHERE id=? AND task=?',jobId,taskId);
    if(!row||row.kind!=='conversation'||row.state!=='done')return null;
    const input=JSON.parse(row.input),event=input?.event;
    if(input.terminal!==true||!event||event.app!==config.appId||event.chat!==config.chatId
      ||event.senderType!=='app'||!/^ou_[\w-]+$/.test(event.sender||'')
      ||!/^om_[\w-]+$/.test(event.id||'')||!/^om_[\w-]+$/.test(input.replyRoot||'')
      ||!['platform-event','platform-history'].includes(event.source))return null;
    const currentTask=store.task(taskId);
    if(currentTask.owner!==config.owner||currentTask.state==='cancelled')return null;
    return await verifySavedProbe({store,config,transport,taskId,input,event});
  }catch{return null;}
}

async function verifySavedProbe({store,config,transport,taskId,input,event}){
  const currentKey=`protocol-card:probe:${taskId}:${event.sender}`;
  const legacyKey=`protocol-probe:${taskId}:${event.sender}`;
  const current=store.one('SELECT value FROM meta WHERE key=?',currentKey);
  const saved=current||store.one('SELECT value FROM meta WHERE key=?',legacyKey);
  if(!saved)return null;
  const probe=JSON.parse(saved.value),challenge=current?probe.challenge:probe.token;
  if(probe?.peer!==event.sender||!/^PC-[a-f0-9]{8}$/.test(challenge||'')||typeof probe.outbox!=='string')return null;
  if(current&&(probe.version!==1||probe.state!=='sent'||probe.task!==taskId||probe.app!==config.appId
    ||probe.chat!==config.chatId||probe.root!==input.replyRoot||typeof probe.exchange!=='string'
    ||!/^om_[\w-]+$/.test(probe.requestId||'')))return null;
  const delivery=store.one(`SELECT d.peer,d.root,d.exchange_id,d.remote,o.body,o.state,o.remote AS outbox_remote
    FROM conversation_deliveries d JOIN outbox o ON o.id=d.outbox
    JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
    WHERE d.app=? AND d.chat=? AND d.outbox=? AND d.delivery='topic' AND v.task=?`,config.appId,config.chatId,probe.outbox,taskId);
  const parsed=delivery&&decode(delivery.body),envelope=parsed?.envelope;
  if(!delivery||delivery.state!=='sent'||!/^om_[\w-]+$/.test(delivery.remote||'')||delivery.outbox_remote!==delivery.remote
    ||delivery.peer!==event.sender||delivery.root!==input.replyRoot||!envelope||envelope.kind!=='request'
    ||envelope.exchange!==delivery.exchange_id||envelope.to!==event.sender||!parsed.body.includes(challenge)
    ||current&&(probe.exchange!==delivery.exchange_id||probe.requestId!==delivery.remote))return null;
  return await verifyDeliveredProbe({store,config,transport,taskId,event,delivery});
}

async function verifyDeliveredProbe({store,config,transport,taskId,event,delivery}){
  const existing=store.one('SELECT value FROM meta WHERE key=?',`protocol-card:peer:${event.sender}`);
  if(existing){
    const evidence=JSON.parse(existing.value);
    if(evidence?.version===1&&evidence.app===config.appId&&evidence.chat===config.chatId&&evidence.peer===event.sender
      &&evidence.request===delivery.remote&&evidence.response===event.id&&evidence.exchange===delivery.exchange_id)return evidence;
  }
  // Bound the reads so a timed-out verification cannot later write evidence.
  const bounded={async getMessage(id){
    let timer;
    try{return await Promise.race([transport.getMessage(id),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('验证读取超时')),5000);})]);}
    finally{clearTimeout(timer);}
  }};
  return await verifyProtocolCardEvidence({store,config,transport:bounded,task:taskId,requestId:delivery.remote,responseId:event.id});
}

// Recover completed callbacks after a restart or an upgrade. Scan only jobs
// associated with explicitly reserved probes and bound network work per pass.
export async function verifyPendingProbes({store,config,transport}){
  try{
    if(!store||!config||config.chatType==='p2p'||typeof transport?.getMessage!=='function')return [];
    const rows=store.all(`SELECT j.id,j.task,j.input FROM jobs j
      WHERE j.state='done' AND j.kind='conversation' AND json_valid(j.input)
      AND EXISTS (SELECT 1 FROM meta p WHERE p.key IN (
        'protocol-card:probe:'||j.task||':'||CASE WHEN json_valid(j.input) THEN json_extract(j.input,'$.event.sender') END,
        'protocol-probe:'||j.task||':'||CASE WHEN json_valid(j.input) THEN json_extract(j.input,'$.event.sender') END))
      ORDER BY j.rowid DESC LIMIT 100`);
    const results=[];let attempted=0;
    let attempts=recoveryAttempts.get(store);
    if(!attempts){attempts=new Map();recoveryAttempts.set(store,attempts);}
    for(const row of rows){
      let input;try{input=JSON.parse(row.input);}catch{continue;}
      const e=input?.event;if(input.terminal!==true||!e||e.app!==config.appId||e.chat!==config.chatId)continue;
      const saved=store.one('SELECT value FROM meta WHERE key=?',`protocol-card:peer:${e.sender}`);
      if(saved)try{const value=JSON.parse(saved.value);if(value?.response===e.id&&value.app===config.appId&&value.chat===config.chatId)continue;}catch{}
      const now=Date.now(),last=attempts.get(e.id);
      if(last!==undefined&&now>=last&&now-last<recoveryIntervalMs)continue;
      if(attempted++>=3)break;
      attempts.delete(e.id);attempts.set(e.id,now);
      if(attempts.size>512)attempts.delete(attempts.keys().next().value);
      const result=await verifyCompletedProbe({store,config,transport,job:row.id,task:row.task});
      if(result)results.push(result);
    }
    return results;
  }catch{return [];}
}
