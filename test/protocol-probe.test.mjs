import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Conversations,decode} from '../lib/conversations.mjs';
import {Feishu} from '../lib/feishu.mjs';
import {messageContent} from '../lib/message-content.mjs';
import {sendProtocolCardProbe} from '../lib/protocol-probe.mjs';

const config={appId:'cli_probe',chatId:'oc_probe',chatType:'group',botId:'ou_bot',owner:'ou_owner',project:'/tmp',runtime:'codex'};
const peer='ou_peer',root='om_root';
function fixture(t){
 const store=new Store(':memory:');new Conversations(store,config);
 const task=store.createTask({title:'probe',owner:config.owner,project:'/tmp',runtime:'codex'});
 store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
 const requests=[],transport=Object.create(Feishu.prototype);transport.config=config;
 transport.participants=async()=>[{id:peer,name:'Peer',type:'app'}];
 transport.client={im:{message:{reply:async request=>{requests.push(request);return {code:0,data:{message_id:'om_probe'}};}}}};
 t.after(()=>store.close());return {store,task,transport,requests,options:{store,config,transport,task:task.id,peer}};
}

test('one probe reserves a linked request, sends a card once, and saves the platform receipt',async t=>{
 const f=fixture(t),r=await sendProtocolCardProbe(f.options);
 assert.equal(r.state,'sent');assert.equal(r.requestId,'om_probe');assert.match(r.challenge,/^PC-[a-f0-9]{8}$/);
 assert.equal(f.requests.length,1);const request=f.requests[0];
 assert.equal(request.path.message_id,root);assert.equal(request.data.reply_in_thread,true);
 assert.equal(request.data.msg_type,'interactive');assert.equal(request.data.uuid,r.outbox);
 const projected=messageContent('interactive',request.data.content),wire=decode(projected.text).envelope;
 assert.equal(wire.kind,'request');assert.equal(wire.to,peer);assert.equal(wire.exchange,r.exchange);
 assert.match(projected.text,new RegExp(r.challenge));assert.match(request.data.content,/<at id=ou_peer>/);
 const out=f.store.one('SELECT * FROM outbox WHERE id=?',r.outbox);
 const delivery=f.store.one('SELECT * FROM conversation_deliveries WHERE outbox=?',r.outbox);
 assert.equal(out.state,'sent');assert.equal(out.remote,'om_probe');assert.equal(delivery.remote,'om_probe');
 assert.equal(f.store.one('SELECT task FROM conversations WHERE root=?',root).task,f.task.id);
 const again=await sendProtocolCardProbe(f.options);assert.equal(again.duplicate,true);assert.equal(again.requestId,'om_probe');
 assert.equal(f.requests.length,1);assert.equal(f.store.one('SELECT COUNT(*) n FROM conversation_deliveries').n,1);
});

test('uncertain sends stay reserved and never resend on repeat',async t=>{
 const f=fixture(t);f.transport.client.im.message.reply=async request=>{f.requests.push(request);throw Error('uncertain network');};
 await assert.rejects(sendProtocolCardProbe(f.options),/uncertain network/);
 const record=JSON.parse(f.store.one('SELECT value FROM meta WHERE key=?',`protocol-card:probe:${f.task.id}:${peer}`).value);
 assert.equal(record.state,'reserved');assert.equal(record.requestId,null);
 assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',record.outbox).state,'reserved');
 const again=await sendProtocolCardProbe(f.options);assert.equal(again.duplicate,true);assert.equal(again.state,'reserved');
 assert.equal(f.requests.length,1);
});

const invalidCases=[
 ['unknown participant',f=>{f.transport.participants=async()=>[];}],
 ['a human participant',f=>{f.transport.participants=async()=>[{id:peer,name:'Human',type:'user'}];}],
 ['duplicate participant identity',f=>{f.transport.participants=async()=>[{id:peer,name:'A',type:'app'},{id:peer,name:'B',type:'app'}];}],
 ['unreadable member directory',f=>{f.transport.participants=async()=>{throw Error('unavailable');};}],
 ['task belongs to another owner',f=>f.store.run('UPDATE tasks SET owner=? WHERE id=?','ou_other',f.task.id)],
 ['wrong application',f=>{f.options.config={...config,appId:'cli_other'};}],
 ['wrong group',f=>{f.options.config={...config,chatId:'oc_other'};}],
 ['private chat',f=>{f.options.config={...config,chatType:'p2p'};}],
 ['cancelled task',f=>f.store.run("UPDATE tasks SET state='cancelled' WHERE id=?",f.task.id)],
 ['uncertain task',f=>f.store.run("UPDATE tasks SET state='uncertain' WHERE id=?",f.task.id)],
 ['pending job',f=>f.store.queue(f.task.id,'conversation',{event:{id:'om_busy'}})],
 ['ambiguous task roots',f=>f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_second',f.task.id)],
];
for(const [name,change] of invalidCases)test('probe rejects '+name+' without sending',async t=>{
 const f=fixture(t);change(f);await assert.rejects(sendProtocolCardProbe(f.options));
 assert.equal(f.requests.length,0);assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,0);
 assert.equal(f.store.one("SELECT COUNT(*) n FROM meta WHERE key LIKE 'protocol-card:probe:%'").n,0);
});

test('concurrent calls reserve once before network and create one message',async t=>{
 const f=fixture(t);let release,calls=0;const gate=new Promise(resolve=>{release=resolve;});
 f.transport.participants=async()=>{if(++calls===2)release();await gate;return [{id:peer,name:'Peer',type:'app'}];};
 const [a,b]=await Promise.all([sendProtocolCardProbe(f.options),sendProtocolCardProbe(f.options)]);
 assert.equal(f.requests.length,1);assert.equal(a.outbox,b.outbox);assert.equal(a.challenge,b.challenge);
 assert.equal([a,b].filter(x=>x.duplicate).length,1);
 assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
});

test('an earlier probe record blocks another send, including a record created during directory lookup',async t=>{
 for(const duringLookup of [false,true]){
  const f=fixture(t),legacy=`protocol-probe:${f.task.id}:${peer}`;
  if(duringLookup)f.transport.participants=async()=>{f.store.run('INSERT INTO meta VALUES(?,?)',legacy,'prior');return [{id:peer,name:'Peer',type:'app'}];};
  else f.store.run('INSERT INTO meta VALUES(?,?)',legacy,'prior');
  await assert.rejects(sendProtocolCardProbe(f.options),/已有探测记录/);
  assert.equal(f.requests.length,0);assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,0);
 }
});

test('a non-card prepared payload is never sent or treated as a successful probe',async t=>{
 const f=fixture(t);f.transport.prepare=out=>({data:{msg_type:'text',content:'{}',uuid:out.id}});
 await assert.rejects(sendProtocolCardProbe(f.options),/协议卡片/);assert.equal(f.requests.length,0);
 const again=await sendProtocolCardProbe(f.options);assert.equal(again.duplicate,true);assert.equal(again.state,'reserved');
});

test('a missing message receipt remains reserved and cannot be retried automatically',async t=>{
 const f=fixture(t);f.transport.client.im.message.reply=async request=>{f.requests.push(request);return {code:0,data:{}};};
 await assert.rejects(sendProtocolCardProbe(f.options));
 const again=await sendProtocolCardProbe(f.options);assert.equal(again.state,'reserved');assert.equal(again.requestId,null);
 assert.equal(f.requests.length,1);
});
