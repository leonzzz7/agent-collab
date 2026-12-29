import {projectVisibleMessage} from './awareness-input.mjs';
import {awarenessFingerprint} from './awareness-service.mjs';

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
  const event={app:row.app,chat:row.chat,id:row.message,sender:row.sender,senderType:row.sender_type,chatType:'group',source:row.source};
  if(row.source==='platform-event'){
    let mentions;try{mentions=JSON.parse(row.mentions||'[]');}catch{return stale();}
    if(!Array.isArray(mentions)||mentions.length>16||!mentions.every(id=>/^ou_[\w-]+$/.test(id)))return stale();
    event.mentions=mentions.map(id=>({id}));event.mentioned=row.mentioned===1;
  }
  for(const value of [{id:row.message,hash:decision.eventHash,event},...decision.evidence]){
    let raw;try{raw=await transport.getMessage(value.id);}
    catch(error){return error?.code==='MESSAGE_DELETED'?stale(value.id===row.message):retry();}
    try{
      const projected=projectVisibleMessage(raw,{app:config.appId,chat:config.chatId,botId:config.botId,event:value.event});
      if(awarenessFingerprint(raw,projected)!==value.hash)return stale();
    }catch{return stale();}
  }
  const current=store.one('SELECT state,attempts,chat,root,body FROM outbox WHERE id=?',out.id);
  const latest=store.one('SELECT state,decision,outbox FROM awareness_intake WHERE app=? AND chat=? AND message=?',row.app,row.chat,row.message);
  if(!current||current.state!=='pending'||current.attempts!==0||current.chat!==out.chat||current.root!==out.root
    ||current.body!==out.body||latest?.state!=='done'||latest.outbox!==out.id||latest.decision!==row.decision)return stale();
  return {applicable:true,status:'ok'};
}
