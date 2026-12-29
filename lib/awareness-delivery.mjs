import {projectVisibleMessage} from './awareness-input.mjs';
import {awarenessFingerprint} from './awareness-service.mjs';

// A semantic task candidate is only valid while the locally registered
// conversation and task remain exactly the same. Public candidates do not
// acquire task authority or rely on a task binding.
function taskBinding(store,config,target){
  if(target?.kind!=='task')return null;
  if(!/^om_[\w-]+$/.test(target.root||'')||!/^T-[\w-]+$/.test(target.task||'')
    ||!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='conversations'"))return false;
  const task=store.one(`SELECT t.id,t.owner,t.project,t.runtime,t.state,t.session FROM conversations v
    JOIN tasks t ON t.id=v.task WHERE v.app=? AND v.chat=? AND v.root=? AND v.task=?`,
    config.appId,config.chatId,target.root,target.task);
  if(!task||task.owner!==config.owner||task.project!==config.project||task.runtime!==config.runtime
    ||!['ready','done'].includes(task.state))return false;
  return JSON.stringify(task);
}

function sourceBelongsToTask(store,config,target,source){
  if(source.id===target.root||source.root===target.root||source.parent===target.root)return true;
  // A sent receipt is authoritative only for the same task, group and topic.
  return !!store.one(`SELECT o.id FROM outbox o JOIN conversations v
    ON v.app=? AND v.chat=o.chat AND v.root=o.root
    WHERE v.chat=? AND v.root=? AND v.task=? AND o.state='sent' AND o.remote=? LIMIT 1`,
    config.appId,config.chatId,target.root,target.task,source.id);
}

// Re-read persisted evidence immediately before the first send. A transport
// error is not evidence that a message was deleted or changed.
export async function verifyAwarenessDelivery({store,config,transport,out,now=Date.now()}={}){
  if(!store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='awareness_intake'"))return {applicable:false};
  const row=store.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND outbox=?',config.appId,config.chatId,out?.id);
  if(!row)return {applicable:false};
  const stale=(deleted=false)=>({applicable:true,status:'stale',deleted});
  const retry=()=>({applicable:true,status:'retry'});
  if(row.state!=='done'||out.state!=='pending'||out.attempts!==0||out.chat!==config.chatId
    ||out.root!==row.message||row.created<now-30*60*1000)return stale();
  let decision;try{decision=JSON.parse(row.decision);}catch{return stale();}
  if(!decision||!/^[a-f0-9]{64}$/.test(decision.eventHash||'')||!Array.isArray(decision.evidence)
    ||decision.evidence.length>12||!decision.evidence.every(x=>/^om_[\w-]+$/.test(x?.id||'')&&/^[a-f0-9]{64}$/.test(x?.hash||'')))return stale();
  const binding=taskBinding(store,config,decision.target);
  if(binding===false)return stale();
  const event={app:row.app,chat:row.chat,id:row.message,sender:row.sender,senderType:row.sender_type,chatType:'group',source:row.source};
  if(row.source==='platform-event'){
    let mentions;try{mentions=JSON.parse(row.mentions||'[]');}catch{return stale();}
    if(!Array.isArray(mentions)||mentions.length>16||!mentions.every(id=>/^ou_[\w-]+$/.test(id)))return stale();
    event.mentions=mentions.map(id=>({id}));event.mentioned=row.mentioned===1;
  }
  const sources=[];
  for(const value of [{id:row.message,hash:decision.eventHash,event},...decision.evidence]){
    let raw;try{raw=await transport.getMessage(value.id);}
    catch(error){return error?.code==='MESSAGE_DELETED'?stale(value.id===row.message):retry();}
    try{
      const projected=projectVisibleMessage(raw,{app:config.appId,chat:config.chatId,botId:config.botId,event:value.event});
      if(awarenessFingerprint(raw,projected)!==value.hash)return stale();
      if(!value.event)sources.push(projected);
    }catch{return stale();}
  }
  const current=store.one('SELECT state,attempts,chat,root,body FROM outbox WHERE id=?',out.id);
  const latest=store.one('SELECT state,decision,outbox FROM awareness_intake WHERE app=? AND chat=? AND message=?',row.app,row.chat,row.message);
  if(!current||current.state!=='pending'||current.attempts!==0||current.chat!==out.chat||current.root!==out.root
    ||current.body!==out.body||latest?.state!=='done'||latest.outbox!==out.id||latest.decision!==row.decision)return stale();
  if(binding!==null&&(taskBinding(store,config,decision.target)!==binding||!sources.length
    ||!sources.every(source=>sourceBelongsToTask(store,config,decision.target,source))))return stale();
  return {applicable:true,status:'ok'};
}
