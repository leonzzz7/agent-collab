import {decode} from './conversations.mjs';
import {messageContent} from './message-content.mjs';

// Evidence is stored in the local group database, never in the model output.
// It is established by an explicitly run end-to-end peer verification.
export function protocolCardPeer(store,config,out){
  if(config.chatType==='p2p'||out.chat!==config.chatId||!out.root||!out.body.includes('\n[agent-collab:v1]'))return null;
  const parsed=decode(out.body),e=parsed.envelope;
  if(!e||!['reply','close'].includes(e.kind))return null;
  const link=store.one(`SELECT d.peer,d.delivery,d.chat,d.root,d.exchange_id,x.peer AS exchange_peer,
    x.last_sent,x.last_received,x.turn FROM conversation_deliveries d JOIN exchanges x
    ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
    WHERE d.app=? AND d.outbox=?`,config.appId,out.id);
  if(!link||link.delivery!=='topic'||link.chat!==out.chat||link.root!==out.root||link.exchange_id!==e.exchange
    ||link.peer!==link.exchange_peer||link.peer!==e.to||e.message!==link.last_sent
    ||e.inReplyTo!==link.last_received||e.turn!==link.turn
    ||!out.body.startsWith(`<at user_id="${link.peer}">协作对象</at>\n`))return null;
  // Preserve protocol bodies whose markup would be altered by card escaping.
  const visible=parsed.body.slice(`<at user_id="${link.peer}">协作对象</at>\n`.length);
  if(/<|!\[|&(?=(?:#\d+|#x[\da-f]+|[a-z]+);)/i.test(visible))return null;
  let evidence;try{evidence=JSON.parse(store.one('SELECT value FROM meta WHERE key=?',`protocol-card:peer:${link.peer}`)?.value||'null');}catch{return null;}
  if(!evidence||evidence.version!==1||evidence.app!==config.appId||evidence.chat!==out.chat||evidence.peer!==link.peer
    ||!/^om_[\w-]+$/.test(evidence.request||'')||!/^om_[\w-]+$/.test(evidence.response||'')
    ||typeof evidence.exchange!=='string'||!evidence.exchange||!Number.isSafeInteger(evidence.verifiedAt))return null;
  return link.peer;
}

// Record compatibility only after platform messages and the resumed local task
// prove a correlated protocol exchange.
export async function verifyProtocolCardEvidence({store,config,transport,task,requestId,responseId}){
  if(!/^om_[\w-]+$/.test(requestId||'')||!/^om_[\w-]+$/.test(responseId||'')||requestId===responseId)throw Error('验证需要两条真实平台消息');
  const link=store.one(`SELECT d.*,o.body,o.state AS outbox_state,o.remote AS outbox_remote,v.task FROM conversation_deliveries d
    JOIN outbox o ON o.id=d.outbox JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
    WHERE d.app=? AND d.chat=? AND d.delivery='topic' AND d.remote=? AND v.task=?`,config.appId,config.chatId,requestId,task);
  if(!link||link.outbox_state!=='sent'||link.outbox_remote!==requestId||store.task(task).owner!==config.owner)throw Error('测试请求缺少已送达的原任务关联');
  const stored=decode(link.body).envelope;
  if(!stored||stored.kind!=='request'||stored.exchange!==link.exchange_id||stored.to!==link.peer)throw Error('测试请求协议不匹配');
  const [request,response]=await Promise.all([transport.getMessage(requestId),transport.getMessage(responseId)]);
  const sender=m=>m.sender?.open_bot_id||m.sender?.id;
  const mentions=m=>(m.mentions||[]).map(x=>typeof x.id==='string'?x.id:x.id?.open_id);
  if(request.message_id!==requestId||request.deleted||request.chat_id!==config.chatId||request.msg_type!=='interactive'
    ||sender(request)!==config.botId||!['app','bot'].includes(request.sender?.sender_type)
    ||!mentions(request).includes(link.peer)||request.root_id!==link.root)throw Error('测试卡片的平台来源或提及不匹配');
  const requestContent=messageContent(request.msg_type,request.body?.content,request.mentions,config.botId);
  if(requestContent.partial)throw Error('测试卡片正文不完整');
  const parsedRequest=decode(requestContent.text),sent=parsedRequest.envelope;
  if(!sent||JSON.stringify(sent)!==JSON.stringify(stored))throw Error('测试卡片的协议内容不匹配');
  const challenges=[...new Set([...parsedRequest.body.matchAll(/\bPC-[a-f0-9]{8}\b/g)].map(x=>x[0]))];
  const storedChallenges=[...new Set([...decode(link.body).body.matchAll(/\bPC-[a-f0-9]{8}\b/g)].map(x=>x[0]))];
  if(challenges.length!==1||storedChallenges.length!==1||storedChallenges[0]!==challenges[0])throw Error('测试卡片缺少唯一验证编号');
  if(response.message_id!==responseId||response.deleted||response.chat_id!==config.chatId
    ||sender(response)!==link.peer||!['app','bot'].includes(response.sender?.sender_type)
    ||response.root_id!==link.root||!mentions(response).includes(config.botId))throw Error('测试回复的平台来源或提及不匹配');
  const responseContent=messageContent(response.msg_type,response.body?.content,response.mentions,config.botId);
  if(responseContent.partial)throw Error('测试回复正文不完整');
  const parsedResponse=decode(responseContent.text),returned=parsedResponse.envelope;
  const responseChallenges=[...new Set([...parsedResponse.body.matchAll(/\bPC-[a-f0-9]{8}\b/g)].map(x=>x[0]))];
  if(responseChallenges.length!==1||responseChallenges[0]!==challenges[0])throw Error('测试回复未确认唯一验证编号');
  if(!returned||!['reply','close'].includes(returned.kind)||returned.exchange!==stored.exchange
    ||(returned.expectsReply&&returned.kind!=='close')||returned.inReplyTo!==stored.message
    ||returned.turn<=stored.turn)throw Error('测试回复未返回匹配的协议回执');
  const key=`protocol-card:peer:${link.peer}`;
  return store.tx(()=>{
    const current=store.one(`SELECT v.task,m.sender,j.id AS job FROM conversations v
      JOIN tasks t ON t.id=v.task
      JOIN conversation_messages m ON m.app=v.app AND m.chat=v.chat AND m.root=v.root
      JOIN jobs j ON j.task=v.task AND json_extract(j.input,'$.event.id')=m.id
      JOIN conversation_deliveries d ON d.app=v.app AND d.chat=v.chat AND d.root=v.root
      JOIN outbox o ON o.id=d.outbox
      JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id
      WHERE v.app=? AND v.chat=? AND v.root=? AND v.task=? AND t.owner=? AND t.state<>'cancelled'
        AND m.id=? AND m.sender=? AND m.sender_type='app'
        AND j.kind='conversation' AND j.state='done' AND json_extract(j.input,'$.terminal')=1
        AND m.body=? AND json_extract(j.input,'$.event.text')=? AND json_extract(j.input,'$.event.sender')=? AND json_extract(j.input,'$.event.app')=?
        AND json_extract(j.input,'$.event.chat')=? AND json_extract(j.input,'$.replyRoot')=?
        AND d.outbox=? AND d.peer=? AND d.exchange_id=? AND d.remote=? AND o.state='sent' AND o.remote=? AND o.body=?
        AND x.state='closed' AND x.last_received=? AND x.turn=?`,
      config.appId,config.chatId,link.root,task,config.owner,responseId,link.peer,parsedResponse.body,parsedResponse.body,link.peer,config.appId,config.chatId,link.root,
      link.outbox,link.peer,stored.exchange,requestId,requestId,link.body,returned.message,returned.turn);
    if(!current)throw Error('测试回复尚未回接原任务');
    const evidence={version:1,app:config.appId,chat:config.chatId,peer:link.peer,request:requestId,response:responseId,exchange:stored.exchange,verifiedAt:Date.now()};
    store.run('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key,JSON.stringify(evidence));
    return evidence;
  });
}
