import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Conversations,decode} from '../lib/conversations.mjs';
import {replyMessage} from '../lib/reply-card.mjs';
import {verifyProtocolCardEvidence} from '../lib/protocol-cards.mjs';

const config={appId:'cli_source',chatId:'oc_group',chatType:'group',botId:'ou_source',owner:'ou_owner',project:'/tmp',runtime:'codex'};
const peer='ou_peer',root='om_root',requestId='om_probe_request',responseId='om_probe_response';
const marker='\n[agent-collab:v1]';
const probe='PC-12ab34cd';

function fixture(){
 const store=new Store(':memory:'),conversations=new Conversations(store,config);
 const task=store.createTask({title:'protocol-card probe',owner:config.owner,project:'/tmp',runtime:'codex'});
 store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
 const requestEnvelope={exchange:'probe-exchange',message:'request-wire',inReplyTo:null,to:peer,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
 const responseEnvelope={exchange:requestEnvelope.exchange,message:'response-wire',inReplyTo:requestEnvelope.message,to:'ou_source_peer_alias',kind:'close',expectsReply:false,turn:2,deadline:requestEnvelope.deadline};
 const requestBody=`<at user_id="${peer}">协作对象</at>\n协议卡片验证 ${probe}${marker}${JSON.stringify(requestEnvelope)}`;
 const responseBody=`@_user_1 已收到 ${probe}${marker}${JSON.stringify(responseEnvelope)}`;
 const outbox=store.send(config.chatId,root,requestBody);
 store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",requestId,outbox);
 store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,root,requestEnvelope.exchange,peer,'closed',null,responseEnvelope.message,2,requestEnvelope.deadline,'hash');
 store.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote) VALUES(?,?,?,?,?,?,'topic',?)",config.appId,outbox,config.chatId,root,requestEnvelope.exchange,peer,requestId);
 const event={app:config.appId,chat:config.chatId,chatType:'group',id:responseId,root,parent:requestId,sender:peer,senderType:'app',mentioned:true,source:'platform-event',text:`已收到 ${probe}`};
 conversations.record(event,root,event.text);
 const job=store.queue(task.id,'conversation',{event,replyRoot:root,exchange:null,terminal:true,notice:false});
 store.run("UPDATE jobs SET state='done' WHERE id=?",job);
 const card=replyMessage(requestBody,null,{protocolPeer:peer});
 const rawRequest={message_id:requestId,chat_id:config.chatId,root_id:root,parent_id:root,msg_type:'interactive',
   sender:{id:config.appId,sender_type:'app',open_bot_id:config.botId},mentions:[{key:'@_user_1',id:{open_id:peer}}],body:{content:card.content}};
 const rawResponse={message_id:responseId,chat_id:config.chatId,root_id:root,parent_id:requestId,msg_type:'text',
   sender:{id:'cli_peer',sender_type:'app',open_bot_id:peer},mentions:[{key:'@_user_1',id:{open_id:config.botId}}],body:{content:JSON.stringify({text:responseBody})}};
 const messages={[requestId]:rawRequest,[responseId]:rawResponse};
 const transport={async getMessage(id){if(!messages[id])throw Error('not found');return structuredClone(messages[id]);}};
 const options={store,config,transport,task:task.id,requestId,responseId};
 return {store,task,job,outbox,requestEnvelope,responseEnvelope,rawRequest,rawResponse,messages,options};
}

async function expectRejected(f){
 let result;try{result=await verifyProtocolCardEvidence(f.options);}catch{}
 assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','protocol-card:peer:'+peer),undefined);
 assert.ok(!result||result.verified!==true);
}

function changeResponse(f,text){
 f.store.run('UPDATE conversation_messages SET body=? WHERE id=?',text,responseId);
 f.store.run("UPDATE jobs SET input=json_set(input,'$.event.text',?) WHERE id=?",text,f.job);
 f.rawResponse.body.content=JSON.stringify({text:'@_user_1 '+text+marker+JSON.stringify(f.responseEnvelope)});
}
function changeRequest(f,text){
 const body=f.store.one('SELECT body FROM outbox WHERE id=?',f.outbox).body.replace(`协议卡片验证 ${probe}`,text);
 f.store.run('UPDATE outbox SET body=? WHERE id=?',body,f.outbox);
 f.rawRequest.body.content=replyMessage(body,null,{protocolPeer:peer}).content;
}

test('only an actual platform card and correlated reply already routed into the source task establish peer evidence',async t=>{
 const f=fixture();t.after(()=>f.store.close());const before=Date.now();
 await verifyProtocolCardEvidence(f.options);
 const raw=f.store.one('SELECT value FROM meta WHERE key=?','protocol-card:peer:'+peer);assert.ok(raw);
 const evidence=JSON.parse(raw.value);
 assert.equal(evidence.version,1);assert.equal(evidence.app,config.appId);assert.equal(evidence.chat,config.chatId);
 assert.equal(evidence.peer,peer);assert.equal(evidence.request,requestId);assert.equal(evidence.response,responseId);
 assert.equal(evidence.exchange,f.requestEnvelope.exchange);assert.ok(evidence.verifiedAt>=before&&evidence.verifiedAt<=Date.now());
 assert.equal(f.store.one('SELECT COUNT(*) n FROM meta WHERE key=?','protocol-card:peer:'+peer).n,1);
});

const invalidCases=[
 ['missing task binding',f=>f.store.run('DELETE FROM conversations WHERE task=?',f.task.id)],
 ['different task',f=>{const other=f.store.createTask({title:'other',owner:config.owner,project:'/tmp',runtime:'codex'});f.options.task=other.id;}],
 ['unsent outbox',f=>f.store.run("UPDATE outbox SET state='pending' WHERE id=?",f.outbox)],
 ['different outbox receipt',f=>f.store.run('UPDATE outbox SET remote=? WHERE id=?','om_wrong',f.outbox)],
 ['wrong recorded peer',f=>f.store.run('UPDATE conversation_deliveries SET peer=? WHERE outbox=?','ou_impostor',f.outbox)],
 ['missing result job',f=>f.store.run('DELETE FROM jobs WHERE id=?',f.job)],
 ['result job still running',f=>f.store.run("UPDATE jobs SET state='running' WHERE id=?",f.job)],
 ['result job has wrong kind',f=>f.store.run("UPDATE jobs SET kind='execute' WHERE id=?",f.job)],
 ['job belongs to another task',f=>{const other=f.store.createTask({title:'other',owner:config.owner,project:'/tmp',runtime:'codex'});f.store.run('UPDATE jobs SET task=? WHERE id=?',other.id,f.job);}],
 ['job names a different message',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.id','om_wrong') WHERE id=?",f.job)],
 ['job names a different sender',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.sender','ou_wrong') WHERE id=?",f.job)],
 ['job names a different topic',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.replyRoot','om_wrong') WHERE id=?",f.job)],
 ['job records a different body',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.text','different') WHERE id=?",f.job)],
 ['job is not a correlated final',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.terminal',json('false')) WHERE id=?",f.job)],
 ['exchange has not closed',f=>f.store.run("UPDATE exchanges SET state='open' WHERE id=?",f.requestEnvelope.exchange)],
 ['exchange has a different final',f=>f.store.run("UPDATE exchanges SET last_received='other' WHERE id=?",f.requestEnvelope.exchange)],
 ['exchange has a different turn',f=>f.store.run('UPDATE exchanges SET turn=9 WHERE id=?',f.requestEnvelope.exchange)],
 ['request is text, not card',f=>{f.rawRequest.msg_type='text';}],
 ['request not addressed to target bot',f=>{f.rawRequest.mentions=[];}],
 ['request sender mismatch',f=>{f.rawRequest.sender.open_bot_id='ou_impostor';}],
 ['request group mismatch',f=>{f.rawRequest.chat_id='oc_wrong';}],
 ['request topic mismatch',f=>{f.rawRequest.root_id='om_other';}],
 ['request marked deleted',f=>{f.rawRequest.deleted=true;}],
 ['request has no challenge',f=>changeRequest(f,'协议卡片验证')],
 ['request has multiple different challenges',f=>changeRequest(f,`协议卡片验证 ${probe} 和 PC-abcdef12`)],
 ['stored request contains another challenge',f=>{const body=f.store.one('SELECT body FROM outbox WHERE id=?',f.outbox).body.replace(`验证 ${probe}`,`验证 ${probe} 和 PC-abcdef12`);f.store.run('UPDATE outbox SET body=? WHERE id=?',body,f.outbox);} ],
 ['platform card has a different challenge',f=>{const card=JSON.parse(f.rawRequest.body.content);card.body.elements[0].content=card.body.elements[0].content.replace(probe,'PC-abcdef12');f.rawRequest.body.content=JSON.stringify(card);} ],
 ['response sender mismatch',f=>{f.rawResponse.sender.open_bot_id='ou_impostor';}],
 ['response group mismatch',f=>{f.rawResponse.chat_id='oc_wrong';}],
 ['response topic mismatch',f=>{f.rawResponse.root_id='om_other';f.rawResponse.parent_id='om_other';}],
 ['response not addressed to source bot',f=>{f.rawResponse.mentions=[];}],
 ['response marked deleted',f=>{f.rawResponse.deleted=true;}],
 ['response has no challenge',f=>changeResponse(f,'本轮未生成最终结论')],
 ['response has multiple different challenges',f=>changeResponse(f,`收到 ${probe} 和 PC-abcdef12`)],
 ['response protocol malformed',f=>{f.rawResponse.body.content=JSON.stringify({text:'bad'+marker+'{bad'});} ],
 ['response content changed after the recorded job',f=>{f.rawResponse.body.content=JSON.stringify({text:'@_user_1 不同内容'+marker+JSON.stringify(f.responseEnvelope)});} ],
 ['response belongs to another exchange',f=>{const e={...f.responseEnvelope,exchange:'unrelated'};f.rawResponse.body.content=JSON.stringify({text:'reply'+marker+JSON.stringify(e)});} ],
 ['response refers to another request',f=>{const e={...f.responseEnvelope,inReplyTo:'wrong'};f.rawResponse.body.content=JSON.stringify({text:'reply'+marker+JSON.stringify(e)});} ],
 ['response is a new request',f=>{const e={...f.responseEnvelope,kind:'request',expectsReply:true};f.rawResponse.body.content=JSON.stringify({text:'reply'+marker+JSON.stringify(e)});} ],
];

for(const [name,change] of invalidCases)test('verification rejects '+name,async t=>{
 const f=fixture();t.after(()=>f.store.close());change(f);await expectRejected(f);
});

test('a result removed while platform evidence is read cannot establish compatibility',async t=>{
 const f=fixture();t.after(()=>f.store.close());const get=f.options.transport.getMessage;
 f.options.transport.getMessage=async id=>{const raw=await get(id);if(id===responseId)f.store.run('DELETE FROM jobs WHERE id=?',f.job);return raw;};
 await expectRejected(f);
});

test('a delivery receipt changed while platform evidence is read cannot establish compatibility',async t=>{
 const f=fixture();t.after(()=>f.store.close());const get=f.options.transport.getMessage;
 f.options.transport.getMessage=async id=>{const raw=await get(id);if(id===responseId)f.store.run('UPDATE outbox SET remote=? WHERE id=?','om_other',f.outbox);return raw;};
 await expectRejected(f);
});
