import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {queueReassignedCrossResult} from '../lib/cross-result-reassignment.mjs';
import {readReassignmentPlatform} from '../lib/reassignment-platform.mjs';

const config={appId:'cli_integration',chatId:'oc_origin',chatType:'group',owner:'ou_owner',botId:'ou_bot',project:'/tmp',runtime:'codex'};
const first='https://github.com/example/repo/pull/121',second='https://github.com/example/repo/pull/124';
const body='PR #124 独立评审：'+second+'，需要核对两项风险。';

async function fixture(t,{runner,member=async()=>true}={}){
  const store=new Store(':memory:'),raw=new Map(),sent=[],calls=[];
  const transport={async getMessage(id){const value=raw.get(id);if(value instanceof Error)throw value;if(!value)throw Error('missing');return structuredClone(value);},
    ownerMember:member,async send(out){sent.push(structuredClone(out));return 'om_delivered_'+sent.length;}};
  const service=new Service(store,transport,config,async(task,kind,prompt,options)=>{
    calls.push({task:task.id,kind,prompt,options});
    if(runner)return runner({task,kind,prompt,options,raw,calls});
    return {session:'original-session',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,
      collaborationResults:[{message:'om_review',disposition:'reply',reply:'发现两项风险，需要本人核对。',reason:'存在实质风险'}]})};
  });
  service.canDeliverCollaboration=chat=>chat==='oc_team';service.reassignmentSince=chat=>chat==='oc_team'?0:null;
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  const source=store.createTask({title:'source',project:config.project,runtime:config.runtime,owner:config.owner});
  const target=store.createTask({title:'target',project:config.project,runtime:config.runtime,owner:config.owner});
  for(const [task,root,subject] of [[source,'om_origin_a',first],[target,'om_origin_b',second]]){
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
    store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject,message:root}));
  }
  store.run("UPDATE tasks SET session='original-session' WHERE id=?",target.id);
  const now=Date.now(),event={app:config.appId,chat:'oc_team',id:'om_review',root:'om_wrong',parent:'om_wrong',
    created:now-1000,sender:'ou_peer',senderType:'app',chatType:'group'};
  const sourceRaw={message_id:event.id,chat_id:event.chat,root_id:event.root,parent_id:event.parent,create_time:String(event.created),
    msg_type:'text',sender:{sender_type:'app',id:'cli_peer',open_bot_id:event.sender},body:{content:JSON.stringify({text:body})}};
  const targetRaw={message_id:'om_right',chat_id:'oc_team',create_time:String(now-2000),msg_type:'text',
    sender:{sender_type:'app',id:config.appId,open_bot_id:config.botId},mentions:[{id:{open_id:event.sender}}],
    body:{content:JSON.stringify({text:'请评审 PR #124 '+second})}};
  raw.set(event.id,sourceRaw);raw.set(targetRaw.message_id,targetRaw);
  service.isolation.quarantine(source,{root:'om_origin_a',target_root:event.root},event,{text:body,partial:false},{notify:false});
  const outbox=store.send('oc_team',null,'邀请');store.run("UPDATE outbox SET state='sent',remote='om_right' WHERE id=?",outbox);
  store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,'om_origin_b','ex_target','ou_peer','open','request',null,1,now+600000,'hash');
  store.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
    VALUES(?,?,?,?,?,?,'registered',?,?,?)`,config.appId,outbox,config.chatId,'om_origin_b','ex_target','ou_peer','om_right','oc_team','om_right');
  store.run('INSERT INTO conversation_participants VALUES(?,?)',outbox,'ou_peer');
  const record={app:config.appId,source_chat:event.chat,source_message:event.id,source_root:event.root,sender:event.sender,
    sender_type:event.senderType,source_parent:event.parent,source_created:event.created,target_remote_root:'om_right',owner:config.owner,body,partial:0};
  const snapshot=await readReassignmentPlatform({transport,config,record,invitationId:'om_right',targetChat:'oc_team',targetSubject:second,
    canAccess:chat=>chat==='oc_team',sinceFor:()=>0});
  const queued=queueReassignedCrossResult({store,service},{message:event.id,targetTask:target.id,targetOutbox:outbox,
    event:snapshot.event,conclusion:snapshot.conclusion,targetHash:snapshot.targetHash,
    authorization:{kind:'local-owner',owner:config.owner,requestId:'owner-test'},now});
  return {store,service,raw,sent,calls,source,target,queued,event,transport};
}

test('corrected review produces one owner-topic report and no repeat reply to collaborator',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.referenceOnly,true);assert.equal(f.calls[0].options.ephemeralFork,true);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'done');
  const reports=f.store.all("SELECT * FROM outbox WHERE state='pending'");assert.equal(reports.length,1);
  assert.equal(reports[0].chat,config.chatId);assert.equal(reports[0].root,'om_origin_b');
  assert.equal(reports[0].owner_report,1);assert.equal(reports[0].reply_peer,null);
  await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.sent[0].root,'om_origin_b');
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE task=?',f.target.id).state,'settled');
  assert.equal(f.store.one('SELECT task FROM task_result_quarantine WHERE message=?',f.event.id).task,f.source.id);
});

test('edited source before assessment blocks only this callback and reports no stale text',async t=>{
  const f=await fixture(t);f.raw.get('om_review').body.content=JSON.stringify({text:'反馈已更改'});
  await f.service.tick();assert.equal(f.calls.length,0);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'failed');
  assert.equal(f.store.task(f.target.id).state,'ready');
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE task=?',f.target.id).state,'pending');
  await f.service.flush();assert.equal(f.sent.length,1);assert.equal(f.sent[0].owner_report,1);
  assert.doesNotMatch(f.sent[0].body,/发现两项风险/);
});

test('edited source after model assessment prevents the old owner report from being committed',async t=>{
  const f=await fixture(t,{runner:async({raw})=>{
    raw.get('om_review').body.content=JSON.stringify({text:'反馈已更改'});
    return {session:'original-session',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,
      collaborationResults:[{message:'om_review',disposition:'reply',reply:'过时正文',reason:'旧结果'}]})};
  }});
  await f.service.tick();assert.equal(f.calls.length,1);await f.service.flush();
  assert.equal(f.sent.length,1);assert.doesNotMatch(f.sent[0].body,/过时正文/);
  assert.equal(f.store.task(f.target.id).state,'ready');
});

test('source changes after commit cancel the old report, keep the obligation and deliver one minimal diagnostic',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;
  f.raw.get('om_review').body.content=JSON.stringify({text:'反馈已更改'});
  await f.service.flush();await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.doesNotMatch(f.sent[0].body,/发现两项风险/);
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE task=?',f.target.id).state,'pending');
  assert.equal(f.store.all("SELECT * FROM outbox WHERE state='cancelled'").length,1);
});

test('transient platform failure retries with durable backoff without blocking another task',async t=>{
  const f=await fixture(t),source=f.raw.get('om_review');f.raw.set('om_review',Error('temporary network'));
  await f.service.tick();assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'pending');
  assert.ok(Number(f.store.one('SELECT value FROM meta WHERE key=?','reassignment:retry:'+f.queued.job).value)>Date.now());
  const other=f.store.createTask({title:'unrelated',project:config.project,runtime:config.runtime,owner:config.owner});
  const otherJob=f.store.queue(other.id,'conversation',{event:{sender:'ou_peer',senderType:'app'}});
  assert.equal(f.store.nextJob().id,otherJob);f.store.run("UPDATE jobs SET state='done' WHERE id=?",otherJob);
  f.raw.set('om_review',source);f.store.run('UPDATE meta SET value=? WHERE key=?',String(Date.now()-1),'reassignment:retry:'+f.queued.job);
  await f.service.tick();assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'done');
  assert.equal(f.calls.length,1);
});

for(const reason of ['decision','sensitive'])test(`${reason} report preserves authorized pending work and waits in the original topic`,async t=>{
  const f=await fixture(t,{runner:async({task,options})=>{
    assert.equal(options.referenceOnly,true);
    return {session:task.session,text:JSON.stringify({reply:'',next:null,progress:null,
      ownerReport:{reason,result:'收到评审意见。',remaining:'需要本人明确处理范围。',nextStep:'请在原话题说明。'},
      collaborationResults:[{message:'om_review',disposition:'owner-needed',reply:'',reason:'需要本人决定'}]})};
  }});
  const saved=f.store.queue(f.target.id,'conversation',{continuationOf:'prior-owner-phase',replyRoot:'om_origin_b',
    event:{app:config.appId,chat:config.chatId,id:'om_owner_instruction',sender:config.owner,senderType:'user',text:'完成既有工作'}});
  const unrelated=f.store.createTask({title:'unrelated',project:config.project,runtime:config.runtime,owner:config.owner});
  const other=f.store.queue(unrelated.id,'conversation',{event:{sender:'ou_peer',senderType:'app'}});
  await f.service.tick();
  assert.equal(f.calls.length,1);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',saved).state,'pending','saved owner phase must not be cancelled');
  assert.equal(f.store.task(f.target.id).state,'waiting');
  assert.equal(f.store.nextJob().id,other,'waiting for a decision must block only the affected phase');
  await f.service.flush();assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].root,'om_origin_b');assert.equal(f.sent[0].chat,config.chatId);assert.equal(f.sent[0].owner_report,1);
  assert.equal(f.sent[0].reply_peer,null);
});

test('a decision with no saved execution phase does not block a later explicit owner task',async t=>{
  const f=await fixture(t,{runner:async({task})=>({session:task.session,text:JSON.stringify({reply:'',next:null,progress:null,
    ownerReport:{reason:'decision',result:'收到评审意见。',remaining:'需要本人明确范围。',nextStep:'请在原话题说明。'},
    collaborationResults:[{message:'om_review',disposition:'owner-needed',reply:'',reason:'需要本人决定'}]})})});
  await f.service.tick();
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.target.id),undefined);
  const id=f.store.queue(f.target.id,'conversation',{replyRoot:'om_origin_b',event:{app:config.appId,chat:config.chatId,
    id:'om_owner_new',sender:config.owner,senderType:'user',text:'请修复 PR #124 的并发问题'}});
  const input=JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',id).input);
  assert.notEqual(input.referenceOnly,true);
});

test('unverified owner membership never falls back to a private message',async t=>{
  const f=await fixture(t,{member:async()=>false});await f.service.tick();await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.task(f.target.id).state,'ready');
  const out=f.store.one("SELECT * FROM outbox WHERE state='pending'");
  assert.ok(out);assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_origin_b');
  assert.equal(out.owner_report,1);assert.equal(out.receive_id_type,'chat_id');
});

test('temporary platform failure before first send holds the same outbox until reverified',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;const source=f.raw.get('om_review');
  const out=f.store.one("SELECT * FROM outbox WHERE state='pending'");f.raw.set('om_review',Error('network unavailable'));
  await f.service.flush();assert.equal(f.sent.length,0);
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'pending');
  assert.equal(f.store.one('SELECT attempts FROM outbox WHERE id=?',out.id).attempts,0);
  f.raw.set('om_review',source);f.store.run('UPDATE meta SET value=? WHERE key=?',String(Date.now()-1),'reassignment:delivery-retry:'+out.id);
  await f.service.flush();await f.service.flush();assert.equal(f.sent.length,1);
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'sent');
});

test('a previously attempted owner notification is uncertain and never sent again',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;const out=f.store.one("SELECT * FROM outbox WHERE state='pending'");
  f.store.run('UPDATE outbox SET attempts=1 WHERE id=?',out.id);await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'uncertain');
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE task=?',f.target.id).state,'pendingDelivery');
});
