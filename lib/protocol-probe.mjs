import {randomBytes} from 'node:crypto';
import {Conversations,decode} from './conversations.mjs';

// The reservation persists before network I/O. A crash or timeout cannot
// create a second request for the same task and peer.
export async function sendProtocolCardProbe({store,config,transport,task,peer}){
  if(!store||!config||config.chatType==='p2p'||!/^cli_[\w-]+$/.test(config.appId||'')
    ||!/^oc_[\w-]+$/.test(config.chatId||'')||!/^ou_[\w-]+$/.test(config.owner||'')
    ||!/^ou_[\w-]+$/.test(config.botId||'')||!/^T-[a-f0-9]{8}$/i.test(task||'')
    ||!/^ou_[\w-]+$/.test(peer||'')||peer===config.botId||peer===config.owner
    ||typeof transport?.participants!=='function'||typeof transport.prepare!=='function'||typeof transport.send!=='function')throw Error('验证请求缺少有效的任务、群或机器人');
  const key=`protocol-card:probe:${task}:${peer}`;
  const previous=()=>{
    const row=store.one('SELECT value FROM meta WHERE key=?',key);
    if(!row){
      if(store.one('SELECT value FROM meta WHERE key=?',`protocol-probe:${task}:${peer}`))throw Error('该任务与机器人已有探测记录，未重新发送');
      return null;
    }
    let record;try{record=JSON.parse(row.value);}catch{throw Error('验证记录不可读，未重新发送');}
    if(!record||record.task!==task||record.peer!==peer||record.app!==config.appId||record.chat!==config.chatId
      ||!['reserved','sent'].includes(record.state)||!record.outbox)throw Error('验证记录不匹配，未重新发送');
    return {...record,duplicate:true};
  };
  const existing=previous();if(existing)return existing;
  const members=await transport.participants(config.chatId);
  const matches=Array.isArray(members)?members.filter(member=>member?.id===peer):[];
  if(matches.length!==1||matches[0].type!=='app')throw Error('无法在目标群唯一核验该机器人');
  const conversations=new Conversations(store,config);
  const challenge='PC-'+randomBytes(4).toString('hex');
  const record=store.tx(()=>{
    const prior=previous();if(prior)return prior;
    const ownerTask=store.task(task);
    const routes=store.all('SELECT root FROM conversations WHERE app=? AND chat=? AND task=?',config.appId,config.chatId,task);
    if(ownerTask.owner!==config.owner||!['ready','done'].includes(ownerTask.state)||routes.length!==1
      ||!/^om_[\w-]+$/.test(routes[0].root||'')
      ||store.one("SELECT id FROM jobs WHERE task=? AND state IN ('pending','running','waiting_approval','uncertain') LIMIT 1",task))throw Error('原任务未绑定、不可用或仍有活跃工作');
    const root=routes[0].root,before=store.one('SELECT COALESCE(MAX(rowid),0) AS n FROM conversation_deliveries').n;
    const body=`这是协议卡片兼容性验证，测试编号 ${challenge}。请在本话题引用本条并直接回复相同编号，使用协作协议返回结果。仅确认消息读取和关联，不执行代码评审、修改文件、部署或其他业务操作。`;
    conversations.complete(ownerTask,{event:{id:'protocol-probe:'+challenge},replyRoot:root,exchange:null,terminal:false,notice:false},
      {text:JSON.stringify({reply:'',next:{recipient:peer,channel:'topic',body}})});
    const rows=store.all("SELECT d.outbox,d.exchange_id FROM conversation_deliveries d WHERE d.rowid>? AND d.app=? AND d.chat=? AND d.root=? AND d.peer=? AND d.delivery='topic'",before,config.appId,config.chatId,root,peer);
    if(rows.length!==1)throw Error('验证请求关联未建立');
    const out=store.one('SELECT * FROM outbox WHERE id=?',rows[0].outbox),envelope=out&&decode(out.body).envelope;
    if(!out||out.state!=='pending'||!envelope||envelope.kind!=='request'||envelope.to!==peer||envelope.exchange!==rows[0].exchange_id)throw Error('验证请求格式无效');
    store.run("UPDATE outbox SET state='reserved' WHERE id=? AND state='pending'",out.id);
    const reserved={version:1,app:config.appId,chat:config.chatId,task,peer,root,challenge,outbox:out.id,exchange:envelope.exchange,state:'reserved',requestId:null};
    store.run('INSERT INTO meta VALUES(?,?)',key,JSON.stringify(reserved));return reserved;
  });
  if(record.duplicate)return record;
  const out=store.one('SELECT * FROM outbox WHERE id=?',record.outbox),currentTask=store.task(task);
  if(!out||out.state!=='reserved'||currentTask.owner!==config.owner||!['ready','done'].includes(currentTask.state)
    ||store.one("SELECT id FROM jobs WHERE task=? AND state IN ('pending','running','waiting_approval','uncertain') LIMIT 1",task))throw Error('验证已保留，原任务状态变化，未发送');
  const outgoing={...out,protocol_peer:peer},prepared=transport.prepare(outgoing);
  if(prepared?.data?.msg_type!=='interactive'||prepared.data.uuid!==out.id||typeof prepared.data.content!=='string')throw Error('验证已保留，无法准备协议卡片');
  outgoing.prepared_payload=JSON.stringify(prepared.data);
  const sent=await transport.send(outgoing),remote=typeof sent==='string'?sent:sent?.messageId;
  if(!/^om_[\w-]+$/.test(remote||''))throw Error('验证已保留，未取得可靠的平台回执');
  store.delivered(out.id,remote,config.appId,()=>{
    conversations.delivered(out,remote,typeof sent==='string'?null:sent?.chatId);
    const row=store.one('SELECT value FROM meta WHERE key=?',key),saved=row&&JSON.parse(row.value);
    if(!saved||saved.state!=='reserved'||saved.outbox!==out.id)throw Error('验证记录发生变化，回执未写入');
    store.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({...saved,state:'sent',requestId:remote}),key);
  });
  return {...record,state:'sent',requestId:remote,duplicate:false};
}
