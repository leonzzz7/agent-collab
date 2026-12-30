import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {TaskIsolation} from '../lib/task-isolation.mjs';
import {CollaborationObligations} from '../lib/collaboration-obligations.mjs';
import {ensureConversationParticipants} from '../lib/cross-group.mjs';
import {queueReassignedCrossResult,verifyReassignedLink,isVerifiedReassignedMessage} from '../lib/cross-result-reassignment.mjs';

const config={appId:'cli_app',chatId:'oc_origin',chatType:'group',owner:'ou_owner',botId:'ou_bot',project:'/tmp',runtime:'codex'};
const first='https://github.com/example/repo/pull/121',second='https://github.com/example/repo/pull/124';
const text='PR #124 独立评审：'+second+'，发现两项风险。';

function fixture(t){
  const store=new Store(':memory:'),conversations=new Conversations(store,config),isolation=new TaskIsolation(store,config);
  ensureConversationParticipants(store);
  const obligations=new CollaborationObligations(store,config),service={config,enabled:true,conversations,isolation,obligations};
  const source=store.createTask({title:'source',project:config.project,runtime:config.runtime,owner:config.owner});
  const target=store.createTask({title:'target',project:config.project,runtime:config.runtime,owner:config.owner});
  target.session='target-session';store.run('UPDATE tasks SET session=? WHERE id=?',target.session,target.id);
  for(const [task,root,subject] of [[source,'om_owner_a',first],[target,'om_owner_b',second]]){
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
    store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject,message:root}));
  }
  const now=Date.now(),peer='ou_peer',event={app:config.appId,chat:'oc_team',id:'om_source_result',root:'om_wrong_invitation',
    parent:'om_wrong_invitation',created:now-1000,sender:peer,senderType:'app',chatType:'group'};
  assert.ok(isolation.quarantine(source,{root:'om_owner_a',target_root:event.root},event,{text,partial:false},{notify:false}).quarantined);
  function delivery(id='om_right_invitation',exchange='ex_target',root='om_owner_b'){
    const outbox=store.send('oc_team',null,'original invitation');
    store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",id,outbox);
    store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,root,exchange,peer,'open','request',null,1,now+600000,'hash');
    store.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
      VALUES(?,?,?,?,?,?,'registered',?,?,?)`,config.appId,outbox,config.chatId,root,exchange,peer,id,'oc_team',id);
    store.run('INSERT INTO conversation_participants VALUES(?,?)',outbox,peer);
    return outbox;
  }
  const outbox=delivery(),args={message:event.id,targetTask:target.id,targetOutbox:outbox,event,
    conclusion:{text,partial:false},targetHash:'a'.repeat(64),authorization:{kind:'local-owner',owner:config.owner,requestId:'owner-request-1'},now};
  t.after(()=>store.close());return {store,service,group:{store,service},source,target,event,args,outbox,delivery};
}

test('explicit local owner routes one verified result without changing physical source or sending',t=>{
  const f=fixture(t),result=queueReassignedCrossResult(f.group,f.args);
  assert.equal(result.task,f.target.id);assert.equal(result.duplicate,false);
  const job=f.store.one('SELECT * FROM jobs WHERE id=?',result.job),input=JSON.parse(job.input);
  assert.equal(job.state,'pending');assert.equal(job.kind,'conversation');assert.equal(input.replyRoot,'om_owner_b');
  assert.equal(input.event.source,'cross-group-result');assert.equal(input.consultationResult.root,'om_wrong_invitation');
  assert.equal(input.consultationResult.message,f.event.id);assert.equal(input.consultationResult.text,text);
  assert.equal(verifyReassignedLink(f.store,config,f.target,input),true);
  assert.equal(isVerifiedReassignedMessage(f.store,config,f.target,f.event.id),true);
  const unrelated=f.store.createTask({title:'unrelated',project:config.project,runtime:config.runtime,owner:config.owner});
  assert.equal(f.service.isolation.isolated(f.source,f.event.id),true);
  assert.equal(f.service.isolation.isolated(f.target,f.event.id),false);
  assert.equal(f.service.isolation.isolated(unrelated,f.event.id),true);
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE task=?',f.target.id).state,'pending');
  assert.equal(f.store.all('SELECT * FROM task_result_quarantine').length,1);
  assert.equal(f.store.all('SELECT * FROM outbox').length,1,'no new message or consultation is sent');
  assert.deepEqual(queueReassignedCrossResult(f.group,f.args),{...result,duplicate:true});
  assert.equal(f.store.all('SELECT * FROM jobs').length,1);
  f.store.run("UPDATE jobs SET state='done' WHERE id=?",result.job);
  assert.equal(isVerifiedReassignedMessage(f.store,config,f.target,f.event.id),true);
});

test('wrong owner, sender, group, root, body or target never creates partial state',t=>{
  const f=fixture(t);
  for(const change of [
    {authorization:{kind:'local-owner',owner:'ou_other',requestId:'x'}},
    {authorization:{kind:'platform-event',owner:config.owner,requestId:'x'}},
    {event:{...f.event,sender:'ou_other'}},{event:{...f.event,chat:'oc_other'}},
    {event:{...f.event,root:'om_other'}},{event:{...f.event,chatType:'p2p'}},
    {conclusion:{text:text+' edited',partial:false}},{conclusion:{text,partial:true}},
    {targetHash:'not-a-hash'},{targetTask:f.source.id},{targetOutbox:'missing'}
  ])assert.throws(()=>queueReassignedCrossResult(f.group,{...f.args,...change}));
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM collaboration_obligations').length,0);
  assert.equal(f.store.all('SELECT * FROM cross_result_reassignments').length,0);
  assert.equal(f.store.all('SELECT * FROM task_result_quarantine').length,1);
});

test('failed obligation registration rolls back the complete transfer transaction',t=>{
  const f=fixture(t);f.service.obligations.accept=()=>null;
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/义务/);
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM conversation_messages WHERE id=?',f.event.id).length,0);
  assert.equal(f.store.all('SELECT * FROM cross_result_reassignments').length,0);
  assert.equal(f.store.all('SELECT * FROM task_result_quarantine').length,1);
});

test('missing delivery, wrong peer, expired exchange, protected task and ambiguous invitations fail closed',t=>{
  const f=fixture(t);
  f.store.run('DELETE FROM conversation_participants WHERE outbox=?',f.outbox);
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/参与者/);
  f.store.run('INSERT INTO conversation_participants VALUES(?,?)',f.outbox,f.event.sender);
  f.store.run("UPDATE outbox SET state='uncertain' WHERE id=?",f.outbox);
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/回执/);
  f.store.run("UPDATE outbox SET state='sent' WHERE id=?",f.outbox);
  f.store.run('UPDATE exchanges SET deadline=? WHERE id=?',f.args.now-1,'ex_target');
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/回执/);
  f.store.run('UPDATE exchanges SET deadline=? WHERE id=?',f.args.now+600000,'ex_target');
  f.store.run("UPDATE tasks SET state='cancelled' WHERE id=?",f.target.id);
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/目标任务/);
  f.store.run("UPDATE tasks SET state='ready' WHERE id=?",f.target.id);
  f.delivery('om_second_invitation','ex_second');
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/不唯一/);
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM cross_result_reassignments').length,0);
});

test('target subject or source provenance changes invalidate an existing reassignment',t=>{
  const f=fixture(t),result=queueReassignedCrossResult(f.group,f.args),job=f.store.one('SELECT input FROM jobs WHERE id=?',result.job);
  const input=JSON.parse(job.input);assert.equal(verifyReassignedLink(f.store,config,f.target,input),true);
  input.consultationResult.root='om_right_invitation';assert.equal(verifyReassignedLink(f.store,config,f.target,input),false);
  input.consultationResult.root=f.event.root;input.event.text+=' changed';assert.equal(verifyReassignedLink(f.store,config,f.target,input),false);
  input.event.text=text;f.store.run("UPDATE task_result_quarantine SET body='' WHERE message=?",f.event.id);
  assert.equal(verifyReassignedLink(f.store,config,f.target,input),false);
  assert.equal(isVerifiedReassignedMessage(f.store,config,f.target,f.event.id),false);
});

test('source task owner and subject must remain bound to the isolated result',t=>{
  const f=fixture(t);
  f.store.run('UPDATE tasks SET owner=? WHERE id=?','ou_other',f.source.id);
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/来源/);
  f.store.run('UPDATE tasks SET owner=? WHERE id=?',config.owner,f.source.id);
  const result=queueReassignedCrossResult(f.group,f.args);
  const input=JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',result.job).input);
  f.store.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({subject:second}),'task-subject:'+f.source.id);
  assert.equal(verifyReassignedLink(f.store,config,f.target,input),false);
});

test('target session must remain bound before and after reassignment',t=>{
  const f=fixture(t);
  f.store.run('UPDATE tasks SET session=NULL WHERE id=?',f.target.id);
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/目标任务/);
  f.store.run('UPDATE tasks SET session=? WHERE id=?',f.target.session,f.target.id);
  const result=queueReassignedCrossResult(f.group,f.args);
  const input=JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',result.job).input);
  f.store.run('UPDATE tasks SET session=? WHERE id=?','different-session',f.target.id);
  assert.equal(verifyReassignedLink(f.store,config,f.target,input),false);
});

test('multiple roots use the root bound to the selected outbox, never the first task root',t=>{
  const f=fixture(t);
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_owner_second',f.target.id);
  const selected=f.delivery('om_other_invite','ex_other','om_owner_second');
  const result=queueReassignedCrossResult(f.group,{...f.args,targetOutbox:selected});
  const input=JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',result.job).input);
  assert.equal(input.replyRoot,'om_owner_second');
  assert.equal(input.consultationResult.root,'om_wrong_invitation');
  assert.equal(verifyReassignedLink(f.store,config,f.target,input),true);
});

test('two eligible tasks for the same subject cannot be chosen by recency',t=>{
  const f=fixture(t),other=f.store.createTask({title:'other',project:config.project,runtime:config.runtime,owner:config.owner});
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_other_owner',other.id);
  f.store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+other.id,JSON.stringify({subject:second,message:'om_other_owner'}));
  assert.throws(()=>queueReassignedCrossResult(f.group,f.args),/目标任务对象不唯一/);
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM cross_result_reassignments').length,0);
});

test('isolation notice identifies the conflicting subjects and only a uniquely registered candidate',t=>{
  const f=fixture(t);
  f.store.run('DELETE FROM task_result_quarantine WHERE message=?',f.event.id);
  f.service.isolation.quarantine(f.source,{root:'om_owner_a',target_root:f.event.root},f.event,{text,partial:false});
  const notice=f.store.one("SELECT body FROM outbox WHERE root='om_owner_a' AND state='pending'");
  assert.match(notice.body,/pull\/121/);assert.match(notice.body,/pull\/124/);
  assert.ok(notice.body.includes(f.target.id));assert.match(notice.body,/本人明确指定/);
});
