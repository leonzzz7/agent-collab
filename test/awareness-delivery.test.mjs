import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {AwarenessQueue} from '../lib/awareness-queue.mjs';
import {projectVisibleMessage} from '../lib/awareness-input.mjs';
import {awarenessFingerprint} from '../lib/awareness-service.mjs';

function fixture(t){
  const c={appId:'cli_a',chatId:'oc_a',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
  const store=new Store(':memory:'),raw=new Map(),sent=[];
  const transport={getMessage:async id=>{const row=raw.get(id);if(row instanceof Error)throw row;return row;},send:async out=>{sent.push(out);return 'om_sent';}};
  const service=new Service(store,transport,c,async()=>{throw Error('model must not run');});
  const queue=new AwarenessQueue(store,c);service.awareness={queue,stop(){}};
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  const created=Date.now()+1,event={app:c.appId,chat:c.chatId,chatType:'group',id:'om_event',sender:'ou_user',
    senderType:'user',created,source:'platform-event',mentions:[],mentioned:false};
  const make=(id,text,sender='ou_user')=>({message_id:id,chat_id:c.chatId,create_time:String(created),msg_type:'text',
    sender:{sender_type:'user',id:sender},body:{content:JSON.stringify({text})}});
  raw.set('om_event',make('om_event','当前问题'));raw.set('om_source',make('om_source','公开依据','ou_other'));
  const project=(id,e)=>{const r=raw.get(id),p=projectVisibleMessage(r,{app:c.appId,chat:c.chatId,botId:c.botId,event:e});return awarenessFingerprint(r,p);};
  assert.ok(queue.enqueue(event,'platform-event').accepted);const claim=queue.claim();assert.ok(claim);
  const decision={kind:'followup',replyNeeded:true,eventHash:project('om_event',event),
    evidence:[{id:'om_source',hash:project('om_source')}],complete:true,target:{kind:'public',root:'om_source',task:null}};
  assert.ok(queue.remember(event.id,claim.claim_token,decision));
  const result=queue.finish(event.id,{token:claim.claim_token,reply:'公开回答'});assert.ok(result.outbox);
  return {store,service,queue,raw,sent,out:result.outbox,config:c,transport};
}

function taskCandidate(f,{sourceRoot='om_task_root'}={}){
  const c=f.config,root='om_task_root';
  const task=f.store.createTask({title:'one',owner:c.owner,project:c.project,runtime:c.runtime});
  f.store.run('UPDATE tasks SET session=? WHERE id=?','session_one',task.id);
  f.store.run('INSERT INTO conversations(app,chat,root,task) VALUES(?,?,?,?)',c.appId,c.chatId,root,task.id);
  f.raw.get('om_source').root_id=sourceRoot;
  const row=f.store.one('SELECT decision FROM awareness_intake WHERE message=?','om_event'),decision=JSON.parse(row.decision);
  const raw=f.raw.get('om_source'),projected=projectVisibleMessage(raw,{app:c.appId,chat:c.chatId,botId:c.botId});
  decision.evidence[0].hash=awarenessFingerprint(raw,projected);
  decision.target={kind:'task',root,task:task.id};
  f.store.run('UPDATE awareness_intake SET decision=? WHERE message=?',JSON.stringify(decision),'om_event');
  return {task,root};
}

test('a group-awareness reply rechecks the source and sends its existing outbox once',async t=>{
  const f=fixture(t);await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'sent');
});

test('edited evidence cancels the unsent response and reclassifies without sending',async t=>{
  const f=fixture(t);f.raw.get('om_source').body.content=JSON.stringify({text:'内容已编辑'});
  await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'cancelled');
  assert.equal(f.store.one('SELECT state FROM awareness_intake WHERE message=?','om_event').state,'pending');
});

test('temporary source read failure retains the original unsent outbox',async t=>{
  const f=fixture(t);f.raw.set('om_source',Error('network unavailable'));await f.service.flush();
  assert.equal(f.sent.length,0);const row=f.store.one('SELECT state,attempts FROM outbox WHERE id=?',f.out);
  assert.equal(row.state,'pending');assert.equal(row.attempts,0);
});

test('a send with uncertain receipt is not automatically repeated',async t=>{
  const f=fixture(t);f.store.run('UPDATE outbox SET attempts=1 WHERE id=?',f.out);await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'uncertain');
});

test('an unchanged same-topic task candidate can be delivered once',async t=>{
  const f=fixture(t);taskCandidate(f);await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'sent');
});

test('a task topic rebound before delivery invalidates the old answer',async t=>{
  const f=fixture(t),{root}=taskCandidate(f),c=f.config;
  const other=f.store.createTask({title:'two',owner:c.owner,project:c.project,runtime:c.runtime});
  f.store.run('UPDATE conversations SET task=? WHERE app=? AND chat=? AND root=?',other.id,c.appId,c.chatId,root);
  await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'cancelled');
});

test('a task changed during platform reread cannot send the old answer',async t=>{
  const f=fixture(t),{task}=taskCandidate(f),get=f.transport.getMessage;
  f.transport.getMessage=async id=>{
    const result=await get(id);
    if(id==='om_source')f.store.run('UPDATE tasks SET state=? WHERE id=?','cancelled',task.id);
    return result;
  };
  await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'cancelled');
});

test('a same-group message from another topic is not task evidence',async t=>{
  const f=fixture(t);taskCandidate(f,{sourceRoot:'om_other_root'});await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'cancelled');
});

test('a sent receipt can bind the exact source to the same task and topic',async t=>{
  const f=fixture(t),{root}=taskCandidate(f,{sourceRoot:null});
  const receipt=f.store.send(f.config.chatId,root,'prior delivered question');
  f.store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",'om_source',receipt);
  await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'sent');
});
