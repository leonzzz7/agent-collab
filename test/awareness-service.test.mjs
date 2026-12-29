import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {AwarenessService} from '../lib/awareness-service.mjs';

const config={appId:'cli_a',chatId:'oc_a',botId:'ou_bot',owner:'ou_owner',since:1,project:'/tmp',runtime:'codex'};
const raw=(id,sender,text,created,extra={})=>({message_id:id,chat_id:'oc_a',create_time:String(created),msg_type:'text',
  sender:sender==='ou_bot'?{sender_type:'app',id:'cli_a',open_bot_id:'ou_bot'}:
    sender==='ou_peer'?{sender_type:'app',id:'cli_peer',open_bot_id:'ou_peer'}:{sender_type:'user',id:sender},
  body:{content:JSON.stringify({text})},...extra});
const event=(id,sender,created,extra={})=>({app:'cli_a',chat:'oc_a',chatType:'group',id,sender,
  senderType:sender==='ou_peer'?'app':'user',created,mentioned:false,text:'unused',...extra});
function fixture(t,handlers={}){
  let now=1_000_000;const s=new Store(':memory:'),messages=new Map();new Conversations(s,config);
  const history={hasMore:false},transport={
    async getMessage(id){if(!messages.has(id))throw Error('unavailable');const value=messages.get(id);
      if(value.deleted){const e=Error('deleted');e.code='MESSAGE_DELETED';throw e;}return structuredClone(value);},
    async history(){return {items:[...messages.values()].map(x=>structuredClone(x)),hasMore:history.hasMore};},
    client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}
  };
  const svc=new AwarenessService(s,transport,config,{clock:()=>now,...handlers});
  t.after(()=>{svc.stop();s.close();});
  return {s,svc,messages,history,now:n=>now=n};
}

test('a public follow-up uses same-group evidence and creates exactly one reply outbox',async t=>{
  let answerInput;
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true}),
    answer:async input=>{answerInput=input;return {reply:'是邮件。',evidence:['om_question']};}});
  f.messages.set('om_question',raw('om_question','ou_bot','这是邮件验证。',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','邮箱还是短信？',1000001));f.history.hasMore=true;
  const e=event('om_reply','ou_user',1000001);assert.ok(f.svc.receive(e,'platform-event').accepted);
  f.now(1000002);await f.svc.process();
  assert.equal(answerInput.complete,false);
  assert.equal(f.s.all('SELECT * FROM outbox').length,1);
  assert.deepEqual({...f.s.one('SELECT chat,root,body FROM outbox')},{chat:'oc_a',root:'om_reply',body:'是邮件。'});
  assert.equal(f.svc.receive(e,'platform-history').duplicate,true);await f.svc.process();
  assert.equal(f.s.all('SELECT * FROM outbox').length,1);
  assert.ok(!JSON.stringify(f.s.all('SELECT * FROM awareness_intake')).includes('邮箱还是短信'));
});

test('edited evidence is not used after classification and stays pending for reconciliation',async t=>{
  let f;
  f=fixture(t,{classify:async input=>{
    f.messages.get('om_question').body.content=JSON.stringify({text:'变更后'});
    return {kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true};
  },answer:async()=>{throw Error('must not answer');}});
  f.messages.set('om_question',raw('om_question','ou_bot','原证据',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','什么意思？',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(f.s.one('SELECT state FROM awareness_intake').state,'pending');
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('cross-group history and hidden cards are not passed as public evidence',async t=>{
  let captured;
  const f=fixture(t,{classify:async input=>{captured=input;return {kind:'ignore',candidates:[],evidence:[],replyNeeded:false};}});
  f.messages.set('om_foreign',raw('om_foreign','ou_user','FOREIGN_PRIVATE',999998,{chat_id:'oc_other'}));
  f.messages.set('om_card',raw('om_card','ou_bot','',999999,{msg_type:'interactive',body:{content:JSON.stringify({elements:[
    {tag:'markdown',content:'公开内容'},{tag:'collapsible_panel',elements:[{tag:'markdown',content:'HIDDEN_PRIVATE'}]}]})}}));
  f.messages.set('om_reply',raw('om_reply','ou_user','随便聊聊',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.ok(!JSON.stringify(captured).includes('FOREIGN_PRIVATE'));
  assert.ok(!JSON.stringify(captured).includes('HIDDEN_PRIVATE'));
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('a task candidate passes only real source IDs to the observation hook',async t=>{
  let observation;
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:false}),
    admitObservation:async input=>{observation=input;return {queued:true};}});
  const task=f.s.createTask({title:'task',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  f.s.run('INSERT INTO conversations VALUES(?,?,?,?)','cli_a','oc_a','om_question',task.id);
  f.messages.set('om_question',raw('om_question','ou_bot','原任务的问题',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','补充事实',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(observation.taskId,task.id);assert.deepEqual(observation.evidence,['om_question']);
  assert.equal(observation.event.source,'platform-event');assert.equal(observation.event.id,'om_reply');
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('bot replies need a verified prior Baymax mention and have a same-topic loop limit',async t=>{
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true}),
    answer:async()=>({reply:'已核对。',evidence:['om_question']})});
  f.messages.set('om_question',raw('om_question','ou_bot','@_user_1 请核对',999999,
    {mentions:[{id:{open_id:'ou_peer'},key:'@_user_1',name:'peer'}]}));
  for(const [id,time] of [['om_one',1000001],['om_two',1000002]]){
    f.messages.set(id,raw(id,'ou_peer','核对结果',time));f.svc.receive(event(id,'ou_peer',time),'platform-event');f.now(time+1);await f.svc.process();
  }
  assert.equal(f.s.all('SELECT * FROM outbox').length,1);
});

test('natural explicit naming can admit a new task without forging a platform mention',async t=>{
  let received;
  const f=fixture(t,{classify:async()=>({kind:'new_task',candidates:[],evidence:[],replyNeeded:false}),
    onNewTask:async e=>{received=e;return {queued:true};}});
  f.messages.set('om_new',raw('om_new','ou_user','请Baymax帮我查一下',1000001));
  f.svc.receive(event('om_new','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(received.mentioned,false);assert.equal(received.sender,'ou_user');assert.equal(received.source,'platform-event');
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('unrelated group chat with no Baymax candidate does not start a model',async t=>{
  const f=fixture(t,{classify:async()=>{throw Error('model must not run');}});
  f.messages.set('om_chat',raw('om_chat','ou_user','午饭吃什么',1000001));
  f.svc.receive(event('om_chat','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(f.s.one('SELECT state FROM awareness_intake').state,'done');
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('already delivered answer in the selected topic is included before deciding to reply',async t=>{
  let answerInput;
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true}),
    answer:async input=>{answerInput=input;return {reply:'',evidence:[]};}});
  f.messages.set('om_question',raw('om_question','ou_bot','问的问题',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','追问',1000001));
  f.messages.set('om_answered',raw('om_answered','ou_bot','已经回答',1000002,{root_id:'om_question'}));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000003);await f.svc.process();
  assert.ok(answerInput.evidence.some(item=>item.message==='om_answered'));
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('public reply is delivered while an unknown task association remains durable and is retried once eligible',async t=>{
  let available=false,calls=0;
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true}),
    admitObservation:async()=>{calls++;if(!available)throw Error('subject missing');return {queued:true};},
    answer:async()=>({reply:'是邮件。',evidence:['om_question']})});
  const task=f.s.createTask({title:'普通事务',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  f.s.run('INSERT INTO conversations VALUES(?,?,?,?)','cli_a','oc_a','om_question',task.id);
  f.messages.set('om_question',raw('om_question','ou_bot','这是邮件验证。',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','邮箱还是短信？',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(f.s.all('SELECT * FROM outbox').length,1);
  assert.equal(f.s.one('SELECT state FROM awareness_observation_pending').state,'pending');
  available=true;f.now(1005003);await f.svc.process();
  assert.equal(calls,2);assert.equal(f.s.one('SELECT state FROM awareness_observation_pending').state,'done');
  assert.equal(f.s.all('SELECT * FROM outbox').length,1);
});

test('an edited source is reclassified before any reply; no stale outbox is created',async t=>{
  let f,calls=0;
  f=fixture(t,{classify:async input=>{calls++;return {kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true};},
    answer:async()=>{if(calls===1)f.messages.get('om_reply').body.content=JSON.stringify({text:'新的问题'});
      return {reply:'这是邮件。',evidence:['om_question']};}});
  f.messages.set('om_question',raw('om_question','ou_bot','这是邮件。',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','旧的问题',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(f.s.one('SELECT state FROM awareness_intake').state,'pending');assert.equal(f.s.all('SELECT * FROM outbox').length,0);
  await f.svc.process();assert.equal(calls,2);assert.equal(f.s.all('SELECT * FROM outbox').length,1);
});

test('a deleted current message is retired and never generates a reply',async t=>{
  let f;f=fixture(t,{classify:async input=>{f.messages.get('om_reply').deleted=true;
    return {kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:true};}});
  f.messages.set('om_question',raw('om_question','ou_bot','这是邮件。',999999));
  f.messages.set('om_reply',raw('om_reply','ou_user','是什么？',1000001));
  f.svc.receive(event('om_reply','ou_user',1000001),'platform-event');f.now(1000002);await f.svc.process();
  assert.equal(f.s.one('SELECT state FROM awareness_intake').state,'expired');
  assert.equal(f.s.all('SELECT * FROM outbox').length,0);
});

test('repeated unmentioned bot conclusions cannot repeatedly enqueue task observations',async t=>{
  let observations=0;
  const f=fixture(t,{classify:async input=>({kind:'followup',candidates:[input.candidates[0].key],evidence:['om_question'],replyNeeded:false}),
    admitObservation:async()=>{observations++;return {queued:true};}});
  const task=f.s.createTask({title:'task',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  f.s.run('INSERT INTO conversations VALUES(?,?,?,?)','cli_a','oc_a','om_question',task.id);
  f.messages.set('om_question',raw('om_question','ou_bot','@_user_1 请核对',999999,
    {mentions:[{id:{open_id:'ou_peer'},key:'@_user_1'}]}));
  for(const [id,time,text] of [['om_one',1000001,'结果相同'],['om_two',1000002,'结果相同'],['om_three',1000003,'新的实质结论']]){
    f.messages.set(id,raw(id,'ou_peer',text,time));f.svc.receive(event(id,'ou_peer',time),'platform-event');f.now(time+1);await f.svc.process();
  }
  assert.equal(observations,2);
});
