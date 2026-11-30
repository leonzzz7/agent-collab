import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {Feishu} from '../lib/feishu.mjs';

const config={appId:'cli_context',chatId:'oc_context',botId:'ou_baymax',owner:'ou_owner',
  project:'/tmp',runtime:'codex',executionMode:'reviewed-autonomy'};
const event=(id='om_question',extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',id,
  sender:'ou_gavin',senderType:'user',mentioned:true,created:Date.now(),
  text:'刚才说的是什么任务，必须现在部署吗？',...extra});
const candidates=[
  {root:'om_release_a',title:'Alpha release PR 7',messages:[{id:'om_public_a',text:'Public Alpha release discussion'}]},
  {root:'om_release_b',title:'Another release',messages:[{id:'om_public_b',text:'Public second release discussion'}]},
];
const reference=(extra={})=>({available:true,partial:false,candidates:structuredClone(candidates),...extra});

function promptContext(prompt){
  const start=prompt.lastIndexOf('\n{');
  assert.ok(start>=0,'runner must receive the existing structured conversation context');
  return JSON.parse(prompt.slice(start+1));
}

function fixture(t,{settings={},lookup=async()=>reference(),runner}={}){
  const store=new Store(':memory:'),reads=[],runs=[],sent=[],topicReads=[];
  let serial=0;
  const transport={
    async send(out){sent.push({...out});return 'om_reply_'+(++serial);},
    async topicContext(root){topicReads.push(root);return {available:true,partial:false,items:[]};},
    async publicGroupContext(e,options){reads.push({event:structuredClone(e),options:structuredClone(options)});return lookup(e,options);},
  };
  const cfg={...config,...settings};
  const service=new Service(store,transport,cfg,async(task,kind,prompt,options)=>{
    const context=promptContext(prompt);
    const call={task:{...task},kind,prompt,context,options};runs.push(call);
    return runner?runner(call):{session:task.session||'reference-session-'+task.id,
      text:JSON.stringify({reply:'相关发布有两个候选，请明确所指的原话题。',next:null})};
  });
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  return {store,service,cfg,reads,runs,sent,topicReads};
}

function seedOldTopic(f,root='om_release_a'){
  const task=f.store.createTask({title:'Original release task',project:f.cfg.project,runtime:'codex',owner:f.cfg.owner});
  f.store.run("UPDATE tasks SET state='failed',session=? WHERE id=?",'old-session-'+root,task.id);
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',f.cfg.appId,f.cfg.chatId,root,task.id);
  f.store.run('INSERT INTO task_threads VALUES(?,?,?,?)',f.cfg.appId,f.cfg.chatId,root,task.id);
  const old=f.store.queue(task.id,'conversation',{event:event(root,{sender:f.cfg.owner,text:'Old queued operation'}),replyRoot:root});
  f.service.conversations.record(event(root,{text:'LOCAL_DB_BODY_MUST_NOT_BE_USED'}),root,'LOCAL_DB_BODY_MUST_NOT_BE_USED');
  // A private consultation is projected into this group table by directReply.
  // Such a row must never become evidence of a public group conversation.
  f.service.conversations.record(event('om_private_projection_'+root,{sender:'ou_private_peer'}),root,'PRIVATE_CONSULTATION_MUST_NOT_BE_EXPOSED');
  return {task:f.store.task(task.id),job:f.store.one('SELECT * FROM jobs WHERE id=?',old)};
}

test('top-level human handoff reads public group references without resuming either original task',async t=>{
  const expected=reference(),f=fixture(t,{lookup:async()=>expected});
  const a=seedOldTopic(f),b=seedOldTopic(f,'om_release_b');
  const question=event('om_question',{thread:'omt_new_top_level_thread'}),received=f.service.receive(question);
  assert.ok(received.queued);
  assert.notEqual(received.task,a.task.id);assert.notEqual(received.task,b.task.id);
  await f.service.tick();
  assert.equal(f.reads.length,1);assert.equal(f.runs.length,1);
  assert.equal(f.reads[0].event.id,question.id);
  assert.equal(f.reads[0].event.root,question.root);
  assert.equal(f.reads[0].event.thread,question.thread,'a new top-level thread ID is not an explicit quote');
  const roots=f.reads[0].options.taskRoots;
  assert.ok(Array.isArray(roots));
  const rootIds=roots.map(root=>root.root);
  assert.ok(rootIds.includes('om_release_a'));assert.ok(rootIds.includes('om_release_b'));
  for(const root of roots){
    assert.equal(typeof root.root,'string');assert.equal(typeof root.taskId,'string');
    assert.deepEqual(Object.keys(root).sort(),['root','taskId'],'database lookup may provide only root/task IDs, never stored bodies');
  }
  const run=f.runs[0];
  assert.deepEqual(run.context.groupContext,expected);
  assert.equal(run.options.referenceOnly,true);
  assert.equal(run.task.id,received.task);assert.equal(run.task.session,null);
  assert.equal(run.context.event.id,question.id);
  for(const secret of ['LOCAL_DB_BODY_MUST_NOT_BE_USED','PRIVATE_CONSULTATION_MUST_NOT_BE_EXPOSED'])assert.ok(!run.prompt.includes(secret));
  for(const old of [a,b]){
    assert.deepEqual(f.store.task(old.task.id),old.task);
    assert.deepEqual(f.store.one('SELECT * FROM jobs WHERE id=?',old.job.id),old.job);
  }
  const ownJob=f.store.one('SELECT * FROM jobs WHERE task=?',received.task);
  assert.equal(ownJob.state,'done');
  assert.equal(JSON.parse(ownJob.input).replyRoot,question.id);
  assert.ok(f.sent.filter(out=>out.receive_id_type!=='open_id').every(out=>out.root===question.id));
  assert.equal(f.store.one('SELECT COUNT(*) n FROM exchanges').n,0);
});

test('confirming one of multiple references keeps the new session and its read-only boundary',async t=>{
  const f=fixture(t);const old=seedOldTopic(f);
  const first=f.service.receive(event());await f.service.tick();
  const session=f.store.task(first.task).session;
  const follow=f.service.receive(event('om_candidate_confirmation',{root:'om_question',text:'我指的是第一个候选 Alpha PR 7。'}));
  assert.equal(follow.task,first.task);await f.service.tick();
  assert.equal(f.reads.length,1,'candidate confirmation must not trigger another unrelated group search');
  assert.equal(f.runs.length,2);
  assert.equal(f.runs[1].task.id,first.task);assert.equal(f.runs[1].task.session,session);
  assert.equal(f.runs[1].options.referenceOnly,true,'clarifying a reference is not authorization to execute it');
  assert.notEqual(session,old.task.session);
  assert.deepEqual(f.store.task(old.task.id),old.task);
  assert.deepEqual(f.store.one('SELECT * FROM jobs WHERE id=?',old.job.id),old.job);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM tasks').n,2);
});

test('a reference-only runner cannot initiate a bot exchange even if its JSON asks for next',async t=>{
  const f=fixture(t,{runner:async call=>({session:'reference-only-session',text:JSON.stringify({reply:'',
    next:{recipient:'ou_other_bot',body:'Execute the release now',channel:'topic'}})})});
  const old=seedOldTopic(f),received=f.service.receive(event());
  await f.service.tick();
  assert.equal(f.runs[0].options.referenceOnly,true);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE task=?',received.task).state,'failed');
  assert.equal(f.store.one('SELECT COUNT(*) n FROM exchanges').n,0);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM conversation_deliveries').n,0);
  assert.ok(!f.store.all('SELECT body FROM outbox').some(out=>out.body.includes('Execute the release now')));
  assert.deepEqual(f.store.task(old.task.id),old.task);
});

test('ordinary new assignments, explicit topic references and bot notices do not read group context',async t=>{
  const cases=[
    ['assignment',{text:'请修复登录页的表单校验并运行相关测试。'}],
    ['root',{root:'om_explicit_root'}],
    ['parent',{parent:'om_explicit_parent'}],
    ['bot',{sender:'ou_peer_bot',senderType:'app'}],
  ];
  for(const [label,extra] of cases){
    const f=fixture(t);
    assert.ok(f.service.receive(event('om_excluded_'+label,extra)).queued,label);
    await f.service.tick();
    assert.equal(f.reads.length,0,label);
    assert.equal(f.runs.length,1,label);
    assert.ok(!f.runs[0].context.groupContext,label);
    assert.equal(f.runs[0].options.referenceOnly,label==='bot',label);
  }
});

test('existing conversation sessions, paired private messages and local CLI inputs never get a group search',async t=>{
  {
    const f=fixture(t);
    const first=f.service.receive(event('om_existing',{text:'请检查本地项目状态。'}));await f.service.tick();
    const session=f.store.task(first.task).session;
    f.service.receive(event('om_existing_followup',{root:'om_existing'}));await f.service.tick();
    assert.equal(f.reads.length,0);assert.equal(f.runs[1].task.session,session);
  }
  {
    const f=fixture(t,{settings:{chatId:'oc_owner_private',chatType:'p2p'}});
    f.service.receive(event('om_private',{chat:f.cfg.chatId,chatType:'p2p',sender:f.cfg.owner,mentioned:false}));await f.service.tick();
    assert.equal(f.reads.length,0);assert.equal(f.runs.length,1);
    assert.notEqual(f.runs[0].options.referenceOnly,true);
  }
  {
    const f=fixture(t),task=f.store.createTask({title:'Local CLI topic',project:f.cfg.project,runtime:'codex',owner:f.cfg.owner});
    f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',f.cfg.appId,f.cfg.chatId,'om_local_root',task.id);
    f.service.conversations.queueLocal(task.id,'om_local_root','local:question','刚才说的是什么任务，必须现在部署吗？');
    await f.service.tick();
    assert.equal(f.reads.length,0);assert.equal(f.runs.length,1);
    assert.equal(f.runs[0].context.event.source,'local-cli');
    assert.notEqual(f.runs[0].options.referenceOnly,true);
  }
});

test('unavailable and partially read references are explicit context and do not fail the conversation job',async t=>{
  const cases=[
    {lookup:async()=>reference({partial:true,reason:'One public topic is unavailable'}),available:true,partial:true},
    {lookup:async()=>({available:false,partial:false,candidates:[],reason:'Missing public history permission'}),available:false,partial:false},
    {lookup:async()=>{throw Error('Public history request failed');},available:false},
  ];
  for(const [index,scenario] of cases.entries()){
    const f=fixture(t,{lookup:scenario.lookup}),old=seedOldTopic(f);
    const received=f.service.receive(event('om_unavailable_'+index));await f.service.tick();
    assert.equal(f.reads.length,1);assert.equal(f.runs.length,1);
    const group=f.runs[0].context.groupContext;
    assert.equal(group.available,scenario.available);
    if(scenario.partial!==undefined)assert.equal(group.partial,scenario.partial);
    assert.ok(typeof group.reason==='string'&&group.reason.length>0);
    assert.equal(f.runs[0].options.referenceOnly,true,'failed retrieval must not relax the execution boundary');
    assert.equal(f.store.one('SELECT state FROM jobs WHERE task=?',received.task).state,'done');
    assert.deepEqual(f.store.task(old.task.id),old.task);
  }
});

test('replayed delivery is deduplicated before lookup, inference or a new reference reply',async t=>{
  const f=fixture(t),question=event();
  const received=f.service.receive(question);await f.service.tick();
  const jobCount=f.store.one('SELECT COUNT(*) n FROM jobs').n;
  const outboxCount=f.store.one('SELECT COUNT(*) n FROM outbox').n;
  assert.equal(f.service.receive(question).duplicate,true);await f.service.tick();
  assert.equal(f.reads.length,1);assert.equal(f.runs.length,1);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,jobCount);
  assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,outboxCount);
  assert.equal(f.runs[0].task.id,received.task);
});

test('history without chat_type inherits group or private scope before deciding whether to read public references',async t=>{
  const transport=Object.create(Feishu.prototype);transport.config={...config};transport.client={};
  const now=Date.now();
  const history={message_id:'om_history_question',chat_id:config.chatId,create_time:String(now),
    thread_id:'omt_new_history_thread',msg_type:'text',sender:{id:'ou_gavin',id_type:'open_id',sender_type:'user'},
    mentions:[{key:'@_user_1',id:config.botId,id_type:'open_id',name:'Baymax'}],
    body:{content:JSON.stringify({text:'@_user_1 刚才说的是什么任务，必须现在部署吗？'})}};
  assert.equal(history.chat_type,undefined);
  const group=transport.forGroup(config.chatId,now-60000),groupEvent=group.fromHistory(history);
  assert.equal(group.config.chatType,'group');assert.equal(groupEvent.chatType,'group');
  assert.equal(groupEvent.source,'platform-history');assert.equal(groupEvent.thread,history.thread_id);
  assert.equal(groupEvent.root,null);assert.equal(groupEvent.parent,null);assert.equal(groupEvent.mentioned,true);
  const g=fixture(t),assigned=g.service.receive(groupEvent);assert.equal(assigned.queued,true);
  await g.service.tick();assert.equal(g.reads.length,1);assert.equal(g.runs[0].options.referenceOnly,true);
  assert.equal(g.runs[0].context.event.chatType,'group');

  const chat='oc_owner_history_private',privateTransport=transport.forPrivate(chat,now-60000);
  const privateEvent=privateTransport.fromHistory({...history,message_id:'om_private_history_question',chat_id:chat,
    thread_id:undefined,mentions:[],sender:{id:config.owner,id_type:'open_id',sender_type:'user'},
    body:{content:JSON.stringify({text:'刚才说的是什么任务，必须现在部署吗？'})}});
  assert.equal(privateTransport.config.chatType,'p2p');assert.equal(privateEvent.chatType,'p2p');
  const p=fixture(t,{settings:{chatId:chat,chatType:'p2p'}});
  assert.equal(p.service.receive(privateEvent).queued,true);await p.service.tick();
  assert.equal(p.reads.length,0);assert.equal(p.runs.length,1);
  assert.notEqual(p.runs[0].options.referenceOnly,true);
});
