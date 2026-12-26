import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {replyMessage} from '../lib/reply-card.mjs';
import {verifyCompletedProbe,verifyPendingProbes} from '../lib/protocol-probe-auto.mjs';

const config={appId:'cli_source',chatId:'oc_group',chatType:'group',botId:'ou_source',owner:'ou_owner',project:'/tmp',runtime:'codex'};
const peer='ou_peer',root='om_root',requestId='om_probe_request',responseId='om_probe_response',marker='\n[agent-collab:v1]',probe='PC-12ab34cd';

function fixture(mode='current'){
 const store=new Store(':memory:'),conversations=new Conversations(store,config);
 const task=store.createTask({title:'probe',owner:config.owner,project:'/tmp',runtime:'codex'});
 store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
 const req={exchange:'probe-exchange',message:'request-wire',inReplyTo:null,to:peer,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
 const res={exchange:req.exchange,message:'response-wire',inReplyTo:req.message,to:'ou_source_peer_alias',kind:'close',expectsReply:false,turn:2,deadline:req.deadline};
 const body=`<at user_id="${peer}">协作对象</at>\n协议卡片验证 ${probe}${marker}${JSON.stringify(req)}`;
 const outbox=store.send(config.chatId,root,body);
 store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",requestId,outbox);
 store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,root,req.exchange,peer,'closed',null,res.message,2,req.deadline,'hash');
 store.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote) VALUES(?,?,?,?,?,?,'topic',?)",config.appId,outbox,config.chatId,root,req.exchange,peer,requestId);
 const event={app:config.appId,chat:config.chatId,chatType:'group',id:responseId,root,parent:requestId,sender:peer,senderType:'app',mentioned:true,source:'platform-event',text:`已收到 ${probe}`};
 conversations.record(event,root,event.text);
 const job=store.queue(task.id,'conversation',{event,replyRoot:root,exchange:null,terminal:true,notice:false});
 store.run("UPDATE jobs SET state='done' WHERE id=?",job);
 const card=replyMessage(body,null,{protocolPeer:peer});
 const request={message_id:requestId,chat_id:config.chatId,root_id:root,msg_type:'interactive',sender:{id:config.appId,sender_type:'app',open_bot_id:config.botId},mentions:[{key:'@_user_1',id:{open_id:peer}}],body:{content:card.content}};
 const response={message_id:responseId,chat_id:config.chatId,root_id:root,msg_type:'text',sender:{id:'cli_peer',sender_type:'app',open_bot_id:peer},mentions:[{key:'@_user_1',id:{open_id:config.botId}}],body:{content:JSON.stringify({text:`@_user_1 已收到 ${probe}${marker}${JSON.stringify(res)}`})}};
 let calls=0;const messages={[requestId]:request,[responseId]:response};
 const transport={async getMessage(id){calls++;if(!messages[id])throw Error('missing');return structuredClone(messages[id]);}};
 const key=mode==='current'?`protocol-card:probe:${task.id}:${peer}`:`protocol-probe:${task.id}:${peer}`;
 const record=mode==='current'?{version:1,app:config.appId,chat:config.chatId,task:task.id,peer,root,challenge:probe,outbox,exchange:req.exchange,state:'sent',requestId}
   :{peer,token:probe,outbox};
 store.run('INSERT INTO meta VALUES(?,?)',key,JSON.stringify(record));
 const options={store,config,transport,job,task:task.id};
 return {store,task,job,outbox,event,key,record,request,response,transport,options,calls:()=>calls};
}

for(const mode of ['current','legacy'])test('completed '+mode+' probe verifies correlated platform evidence once',async t=>{
 const f=fixture(mode);t.after(()=>f.store.close());
 const evidence=await verifyCompletedProbe(f.options);
 assert.equal(evidence.peer,peer);assert.equal(evidence.request,requestId);assert.equal(evidence.response,responseId);
 assert.equal(f.calls(),2);assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job).state,'done');
 assert.equal((await verifyCompletedProbe(f.options)).response,responseId);assert.equal(f.calls(),2);
});

const invalid=[
 ['no probe record',f=>f.store.run('DELETE FROM meta WHERE key=?',f.key)],
 ['job running',f=>f.store.run("UPDATE jobs SET state='running' WHERE id=?",f.job)],
 ['different task',f=>f.options.task='T-00000000'],
 ['non-terminal',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.terminal',json('false')) WHERE id=?",f.job)],
 ['wrong sender type',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.senderType','user') WHERE id=?",f.job)],
 ['wrong sender identity',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.sender','ou_wrong') WHERE id=?",f.job)],
 ['wrong event source',f=>f.store.run("UPDATE jobs SET input=json_set(input,'$.event.source','local-cli') WHERE id=?",f.job)],
 ['unsent request',f=>f.store.run("UPDATE outbox SET state='pending' WHERE id=?",f.outbox)],
 ['wrong platform receipt',f=>f.store.run("UPDATE outbox SET remote='om_wrong' WHERE id=?",f.outbox)],
 ['wrong challenge',f=>f.store.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({...f.record,challenge:'PC-abcdabcd'}),f.key)],
 ['wrong exchange',f=>f.store.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({...f.record,exchange:'elsewhere'}),f.key)],
 ['cancelled task',f=>f.store.run("UPDATE tasks SET state='cancelled' WHERE id=?",f.task.id)],
];
for(const [name,change] of invalid)test('ignores '+name+' without platform reads',async t=>{
 const f=fixture();t.after(()=>f.store.close());change(f);
 assert.equal(await verifyCompletedProbe(f.options),null);assert.equal(f.calls(),0);
 assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','protocol-card:peer:'+peer),undefined);
});

test('network failure or forged platform source leaves the completed task and evidence unchanged',async t=>{
 for(const failure of ['network','sender']){
  const f=fixture();t.after(()=>f.store.close());
  if(failure==='network')f.transport.getMessage=async()=>{throw Error('network offline');};
  else f.response.sender.open_bot_id='ou_impostor';
  assert.equal(await verifyCompletedProbe(f.options),null);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job).state,'done');
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','protocol-card:peer:'+peer),undefined);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
 }
});

test('restart scan recovers a completed callback without sending a request',async t=>{
 for(const mode of ['current','legacy']){
  const f=fixture(mode);t.after(()=>f.store.close());
  const results=await verifyPendingProbes({store:f.store,config,transport:f.transport});
  assert.equal(results.length,1);assert.equal(results[0].response,responseId);assert.equal(f.calls(),2);
  assert.deepEqual(await verifyPendingProbes({store:f.store,config,transport:f.transport}),[]);assert.equal(f.calls(),2);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
 }
});

test('restart scan rate-limits failed reads per response and retries after five minutes',async t=>{
 const f=fixture();t.after(()=>f.store.close());let calls=0;
 f.transport.getMessage=async()=>{calls++;throw Error('offline');};
 const clock=t.mock.method(Date,'now',()=>1_000_000);
 const opts={store:f.store,config,transport:f.transport};
 assert.deepEqual(await verifyPendingProbes(opts),[]);assert.equal(calls,2);
 assert.deepEqual(await verifyPendingProbes(opts),[]);assert.equal(calls,2);
 clock.mock.mockImplementation(()=>1_300_000);
 assert.deepEqual(await verifyPendingProbes(opts),[]);assert.equal(calls,4);
});
