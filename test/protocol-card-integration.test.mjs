import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {Feishu,normalize} from '../lib/feishu.mjs';
import {decode} from '../lib/conversations.mjs';
import {replyMessage} from '../lib/reply-card.mjs';
import {protocolCardPeer} from '../lib/protocol-cards.mjs';
import {messageContent} from '../lib/message-content.mjs';
import {subjectOf} from '../lib/task-subject.mjs';

const group='oc_protocol',source={appId:'cli_source',chatId:group,chatType:'group',owner:'ou_owner',botId:'ou_source',project:'/tmp',runtime:'codex'};
const receiver={...source,appId:'cli_receiver',owner:'ou_peer_owner',botId:'ou_peer'};
const normal=(config,text,id,extra={})=>({app:config.appId,chat:group,chatType:'group',id,
  sender:config.owner,senderType:'user',text,mentioned:true,...extra});
const transport=()=>({send:async out=>'om_sent_'+out.id});
const result=(task,body)=>({session:task.session||'session-'+task.id,text:JSON.stringify({reply:'',next:null,...body})});
const fakeMentions=id=>[{key:'@_user_1',id:{open_id:id},name:'Agent'}];

test('verified protocol card survives platform hydration and returns its correlated terminal result exactly once',async t=>{
 const aStore=new Store(':memory:'),bStore=new Store(':memory:');let calls=0;
 const a=new Service(aStore,transport(),source,async task=>result(task,++calls===1
   ?{next:{recipient:'ou_peer',channel:'topic',body:'请只读核验测试对象 DISPLAY-42。'}}
   :{reply:'已收到核验结论。'}));
 const b=new Service(bStore,transport(),receiver,async task=>result(task,{reply:'**核验完成**：DISPLAY-42 的对象一致。'}));
 t.after(async()=>{a.disable();b.disable();await a.reactions.stop();await b.reactions.stop();aStore.close();bStore.close();});

 const started=a.receive(normal(source,'请询问协作对象','om_root'));await a.tick();await a.flush();
 const request=aStore.all('SELECT * FROM outbox').find(x=>decode(x.body).envelope?.kind==='request');
 const envelope=decode(request.body).envelope;
 const e=normalize(receiver.appId,{sender:{sender_type:'bot',sender_id:{open_id:'ou_source_peer_alias'}},message:{
   message_id:'om_request',chat_id:group,chat_type:'group',root_id:'om_root',message_type:'text',
   content:JSON.stringify({text:request.body}),mentions:fakeMentions(receiver.botId)}},receiver.botId);
 assert.equal(b.receive(e).queued,true);await b.tick();await b.flush();
 const response=bStore.all('SELECT * FROM outbox').find(x=>decode(x.body).envelope?.kind==='close');
 const responseEnvelope=decode(response.body).envelope;
 assert.equal(responseEnvelope.exchange,envelope.exchange);assert.equal(responseEnvelope.inReplyTo,envelope.message);
 const evidence={version:1,app:receiver.appId,chat:group,peer:'ou_source_peer_alias',
   request:'om_verified_request',response:'om_verified_response',exchange:'verified-exchange',verifiedAt:Date.now()};
 const evidenceKey='protocol-card:peer:'+evidence.peer;
 assert.equal(protocolCardPeer(bStore,receiver,response),null);
 bStore.run('INSERT INTO meta VALUES(?,?)',evidenceKey,JSON.stringify(evidence));
 assert.equal(protocolCardPeer(bStore,receiver,response),evidence.peer);
 assert.equal(protocolCardPeer(bStore,{...receiver,chatType:'p2p'},response),null);
 assert.equal(protocolCardPeer(bStore,{...receiver,appId:'cli_foreign'},response),null);
 assert.equal(protocolCardPeer(bStore,receiver,{...response,chat:'oc_other'}),null);
 assert.equal(protocolCardPeer(bStore,receiver,{...response,root:'om_other'}),null);
 assert.equal(protocolCardPeer(bStore,receiver,{...response,id:'another-outbox'}),null);
 const tampered=body=>({...response,body});
 const marker='\n[agent-collab:v1]',cut=response.body.lastIndexOf(marker),prefix=response.body.slice(0,cut);
 for(const change of [{to:'ou_other'},{message:'wrong'},{inReplyTo:'wrong'},{exchange:'other'},{turn:99},{kind:'request'}]){
   assert.equal(protocolCardPeer(bStore,receiver,tampered(prefix+marker+JSON.stringify({...responseEnvelope,...change}))),null);
 }
 assert.equal(protocolCardPeer(bStore,receiver,tampered(prefix+marker+'{bad json')),null);
 assert.equal(protocolCardPeer(bStore,receiver,tampered(response.body.replace('协作对象','未经核验'))),null);
 for(const content of ['比较 A < B','原样 &lt; 值','![image](img_resource)','`a < b`']){
   assert.equal(protocolCardPeer(bStore,receiver,tampered(prefix+'\n'+content+marker+JSON.stringify(responseEnvelope))),null);
 }
 for(const change of [{chat:'oc_other'},{app:'cli_other'},{peer:'ou_other'},{request:'bad'},{response:null},{exchange:''},{version:0},{verifiedAt:'yesterday'}]){
   bStore.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({...evidence,...change}),evidenceKey);
   assert.equal(protocolCardPeer(bStore,receiver,response),null);
 }
 bStore.run('UPDATE meta SET value=? WHERE key=?','{broken',evidenceKey);
 assert.equal(protocolCardPeer(bStore,receiver,response),null);
 bStore.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify(evidence),evidenceKey);
 const presentation={status:'completed',model:'test-model',durationMs:2,steps:[],stepCount:0};
 // Each Feishu application sees its own open_id for the same other bot.
 const payload=replyMessage(response.body,presentation,{protocolPeer:'ou_source_peer_alias'});
 assert.equal(payload.msg_type,'interactive');

 // Feishu events can contain a generic upgrade placeholder. Hydration obtains
 // the original card, while the receiver-local event mention routes the task.
 const f=Object.create(Feishu.prototype);f.config=source;
 f.client={im:{message:{get:async()=>({code:0,data:{items:[{message_id:'om_response',chat_id:group,root_id:'om_root',
   msg_type:'interactive',sender:{id:'cli_receiver',sender_type:'app',open_bot_id:'ou_peer'},
   body:{content:payload.content}}]}})}}};
 const raw={sender:{sender_type:'bot',sender_id:{app_id:'cli_receiver'}},message:{message_id:'om_response',chat_id:group,
   chat_type:'group',root_id:'om_root',message_type:'interactive',content:'{"elements":[]}',mentions:fakeMentions(source.botId)}};
 const unaddressed=await f.liveEvent({...raw,message:{...raw.message,mentions:[]}});
 assert.equal(unaddressed.mentioned,false);assert.equal(a.receive(unaddressed).ignored,'unaddressed-bot');
 const received=await f.liveEvent(raw),decoded=decode(received.text);
 assert.equal(received.mentioned,true);assert.equal(received.sender,'ou_peer');
 assert.deepEqual(decoded.envelope,responseEnvelope);assert.match(decoded.body,/DISPLAY-42/);
 const returned=a.receive(received);assert.equal(returned.task,started.task);assert.equal(returned.closed,true);
 assert.equal(a.receive(received).duplicate,true);await a.tick();await a.flush();
 assert.equal(calls,2);assert.equal(aStore.one('SELECT COUNT(*) n FROM jobs WHERE task=?',started.task).n,2);
 assert.equal(aStore.one('SELECT state FROM exchanges WHERE id=?',envelope.exchange).state,'closed');
});

test('unverified peers receive one readable text protocol payload with an intact envelope',()=>{
 const envelope={exchange:'ex',message:'m',inReplyTo:'request',to:'ou_peer',kind:'close',expectsReply:false,turn:2,deadline:Date.now()+60000};
 const body='<at user_id="ou_peer">协作对象</at>\n**已完成** [报告](https://example.com/report)\n[agent-collab:v1]'+JSON.stringify(envelope);
 const payload=replyMessage(body);assert.equal(payload.msg_type,'text');
 const text=JSON.parse(payload.content).text,projected=decode(text);
 assert.deepEqual(projected.envelope,envelope);assert.match(projected.body,/已完成 报告（https:\/\/example.com\/report）/);
 assert.ok(!projected.body.includes('**'));
});

test('uncertain protocol-card retry reuses the identical saved payload after compatibility evidence changes',async t=>{
 const store=new Store(':memory:'),attempts=[],adapter=Object.create(Feishu.prototype);
 adapter.config=source;
 const evidence={version:1,app:source.appId,chat:group,peer:'ou_peer',request:'om_verified_request',
   response:'om_verified_response',exchange:'verified-exchange',verifiedAt:Date.now()};
 const key='protocol-card:peer:ou_peer';
 adapter.client={im:{message:{reply:async request=>{
   attempts.push(request.data);
   if(attempts.length===1){store.run('DELETE FROM meta WHERE key=?',key);throw Error('uncertain timeout');}
   return {code:0,data:{message_id:'om_response'}};
 }}}};
 const svc=new Service(store,adapter,source,async task=>result(task,{reply:'**核验完成**。'}));
 t.after(async()=>{svc.disable();await svc.reactions.stop();store.close();});
 store.run('INSERT INTO meta VALUES(?,?)',key,JSON.stringify(evidence));
 const envelope={exchange:'retry-exchange',message:'upstream',inReplyTo:null,to:source.botId,kind:'request',
   expectsReply:true,turn:1,deadline:Date.now()+60000};
 const event=normal(source,'核验\n[agent-collab:v1]'+JSON.stringify(envelope),'om_incoming',{
   root:'om_root',sender:'ou_peer',senderType:'app'});
 assert.equal(svc.receive(event).queued,true);await svc.tick();await svc.flush();
 assert.equal(attempts.length,2);assert.equal(attempts[0].msg_type,'interactive');assert.deepEqual(attempts[1],attempts[0]);
 const out=store.one('SELECT * FROM outbox WHERE id=?',attempts[0].uuid);
 assert.equal(out.state,'sent');assert.equal(out.attempts,1);assert.equal(out.remote,'om_response');
 assert.equal(store.one('SELECT value FROM meta WHERE key=?',key),undefined);
});

test('a later same-number reference cannot become the repository of an ambiguous PR declaration',()=>{
 const envelope={exchange:'ex',message:'m',inReplyTo:'request',to:'ou_peer',kind:'close',expectsReply:false,turn:2,deadline:Date.now()+60000};
 const secondary='https://github.com/another/repository/pull/78';
 const body='<at user_id="ou_peer">协作对象</at>\nPR #78 独立评审结果\nPR #78: '+secondary+' 是另一个仓库的参考。\n[agent-collab:v1]'+JSON.stringify(envelope);
 const card=replyMessage(body,null,{protocolPeer:'ou_peer'});
 const projected=messageContent('interactive',card.content).text;
 assert.notEqual(subjectOf(projected).subject,secondary);
 assert.deepEqual(decode(projected).envelope,envelope);
});
