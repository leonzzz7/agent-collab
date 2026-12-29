import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {AwarenessQueue} from '../lib/awareness-queue.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {ensureGroupObservations} from '../lib/group-observation.mjs';

const config={appId:'cli_a',chatId:'oc_a',botId:'ou_bot',owner:'ou_owner',since:1};
const event=(created,fields={})=>({app:'cli_a',chat:'oc_a',chatType:'group',id:'om_a',sender:'ou_user',senderType:'user',created,...fields});
function fixture(t){let now=1_000_000;const s=new Store(':memory:');t.after(()=>s.close());
  const q=new AwarenessQueue(s,config,{clock:()=>now,ttlMs:100000,leaseMs:1000,capacity:2});return {s,q,now:n=>now=n};}

test('only eligible verified sources enter the queue and the body is never persisted',t=>{
  const {s,q}=fixture(t),e=event(1_000_001,{text:'private-body-not-for-storage'});
  assert.equal(q.enqueue(e,'platform-event').accepted,true);
  assert.equal(q.enqueue(e,'platform-history').duplicate,true);
  assert.equal(q.enqueue({...e,sender:'ou_other'},'platform-event').reason,'identity-conflict');
  for(const fields of [{chat:'oc_other'},{chatType:'p2p'},{sourceChat:'oc_other'},{sender:'ou_bot'},{created:999999}])
    assert.equal(q.enqueue({...e,id:'om_b',...fields},'platform-event').accepted,false);
  assert.equal(q.enqueue({...e,id:'om_b'},'local-cli').accepted,false);
  assert.ok(!JSON.stringify(s.all('SELECT * FROM awareness_intake')).includes('private-body-not-for-storage'));
});

test('a claim is leased, restart reclaim uses a new token, and only one outbox is committed',t=>{
  const {s,q,now}=fixture(t),e=event(1_000_001);
  assert.ok(q.enqueue(e,'platform-event').accepted);now(1_000_010);
  const first=q.claim();assert.ok(first.claim_token);assert.equal(q.claim(),null);
  now(1_001_011);const second=q.claim();assert.notEqual(first.claim_token,second.claim_token);
  assert.equal(q.finish(e.id,{reply:'stale',token:first.claim_token}).finished,false);
  const result=q.finish(e.id,{reply:'checked',token:second.claim_token});assert.ok(result.finished);
  assert.equal(q.finish(e.id,{reply:'duplicate',token:second.claim_token}).finished,false);
  assert.equal(s.all('SELECT * FROM outbox').length,1);
  assert.deepEqual({...s.one('SELECT chat,root,body FROM outbox')},{chat:'oc_a',root:'om_a',body:'checked'});
});

test('failed assessments retry without losing work and old or unsafe outputs never send',t=>{
  const {s,q,now}=fixture(t),e=event(1_000_001);
  q.enqueue(e,'platform-event');now(1_000_010);let row=q.claim();
  assert.throws(()=>q.finish(e.id,{reply:'<at user_id="ou_owner">x</at>',token:row.claim_token}),/格式/);
  assert.equal(q.retry(e.id,row.claim_token),true);assert.equal(q.claim(),null);
  now(1_005_011);row=q.claim();assert.ok(row);now(1_100_002);
  assert.deepEqual(q.finish(e.id,{reply:'too late',token:row.claim_token}),{finished:false,expired:true});
  assert.equal(s.all('SELECT * FROM outbox').length,0);
});

test('capacity records an overflow rather than overwriting pending work',t=>{
  const {s,q}=fixture(t);
  assert.ok(q.enqueue(event(1_000_001),'platform-event').accepted);
  assert.ok(q.enqueue(event(1_000_002,{id:'om_b'}),'platform-event').accepted);
  assert.equal(q.enqueue(event(1_000_003,{id:'om_c'}),'platform-event').reason,'overflow');
  assert.ok(s.one("SELECT value FROM meta WHERE key='awareness:overflow'"));
  assert.equal(s.all('SELECT * FROM awareness_intake').length,2);
});

test('an immutable classification decision survives retry without storing public text',t=>{
  const {s,q,now}=fixture(t),e=event(1_000_001),hash='a'.repeat(64);
  q.enqueue(e,'platform-event');now(1_000_010);const first=q.claim();
  const decision={kind:'followup',replyNeeded:true,eventHash:hash,evidence:[{id:'om_source',hash}],complete:true,
    target:{kind:'task',root:'om_root',task:'T-123'}};
  assert.equal(q.remember(e.id,first.claim_token,decision),true);
  assert.equal(q.retry(e.id,first.claim_token),true);now(1_005_011);const again=q.claim();
  assert.deepEqual(JSON.parse(again.decision),decision);
  assert.equal(q.remember(e.id,again.claim_token,{...decision,target:{...decision.target,task:'T-other'}}),false);
  assert.equal(s.one('SELECT count(*) AS n FROM outbox').n,0);
});

test('live mention evidence wins over a duplicate history event',t=>{
  const {s,q}=fixture(t),e=event(1_000_001,{mentions:[{id:'ou_user'},{id:'ou_peer'}],mentioned:false});
  q.enqueue(e,'platform-history');q.enqueue(e,'platform-event');
  q.enqueue({...e,mentions:[]},'platform-history');
  const row=s.one('SELECT source,mentions,mentioned FROM awareness_intake');
  assert.equal(row.source,'platform-event');assert.deepEqual(JSON.parse(row.mentions),['ou_user','ou_peer']);assert.equal(row.mentioned,0);
});

test('expired pending intake is swept even when it is the only work and no longer consumes capacity',t=>{
  const {s,q,now}=fixture(t);q.enqueue(event(1_000_001),'platform-event');
  now(1_100_002);q.sweep();
  assert.equal(s.all('SELECT * FROM awareness_intake').length,0);
  assert.equal(s.one("SELECT value FROM meta WHERE key='awareness:expired-count'").value,'1');
  assert.ok(q.enqueue(event(1_100_003,{id:'om_new'}),'platform-event').accepted);
});

test('an exact delivered outstanding exchange creates a temporary barrier for its unique task only',t=>{
  const {s,q,now}=fixture(t);new Conversations(s,config);
  const task=s.createTask({title:'original',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  s.run('INSERT INTO conversations VALUES(?,?,?,?)','cli_a','oc_a','om_root',task.id);
  s.queue(task.id,'conversation',{continuationOf:'prior'});
  s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)','cli_a','oc_a','om_root','ex','ou_user','open','sent',null,1,1_100_000,'hash');
  const out=s.send('oc_a','om_root','question');s.run("UPDATE outbox SET state='sent',remote='om_question' WHERE id=?",out);
  s.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat) VALUES(?,?,?,?,?,?,?,?,?)',
    'cli_a',out,'oc_a','om_root','ex','ou_user','topic','om_question','oc_a');
  assert.ok(q.enqueue(event(1_000_001),'platform-event').accepted);
  assert.equal(s.one('SELECT task FROM awareness_intake_barriers WHERE state=?','pending').task,task.id);
  now(1_000_002);const job=q.claim();q.finish(job.message,{token:job.claim_token});
  assert.equal(s.one('SELECT state FROM awareness_intake_barriers').state,'released');
});

test('bot observation and reply share one durable content budget',t=>{
  const {q,now}=fixture(t),hash='a'.repeat(64);
  q.enqueue(event(1_000_001,{id:'om_one',sender:'ou_peer',senderType:'app'}),'platform-event');now(1_000_002);
  let job=q.claim();assert.ok(q.reserveBot(job.message,job.claim_token,'ou_peer','om_root',hash));
  q.retry(job.message,job.claim_token);now(1_005_003);job=q.claim();
  assert.ok(q.reserveBot(job.message,job.claim_token,'ou_peer','om_root',hash),'same message retry keeps reservation');
  q.finish(job.message,{token:job.claim_token});
  q.enqueue(event(1_005_004,{id:'om_two',sender:'ou_peer',senderType:'app'}),'platform-event');now(1_005_005);job=q.claim();
  assert.equal(q.reserveBot(job.message,job.claim_token,'ou_peer','om_root',hash),false,'same content cannot open another observation');
  assert.ok(q.reserveBot(job.message,job.claim_token,'ou_peer','om_root','b'.repeat(64)),'new information may proceed');
});

test('unattempted stale outbox is canceled and its event is reclassified once',t=>{
  const {s,q,now}=fixture(t),e=event(1_000_001);q.enqueue(e,'platform-event');now(1_000_002);
  const job=q.claim(),out=q.finish(e.id,{token:job.claim_token,reply:'旧答复'}).outbox;
  assert.equal(q.invalidate(e.id,{outboxId:out}).status,'reclassify');
  assert.equal(s.one('SELECT state FROM outbox WHERE id=?',out).state,'cancelled');
  const retry=q.claim();assert.ok(retry);const next=q.finish(e.id,{token:retry.claim_token,reply:'新答复'}).outbox;
  assert.notEqual(next,out);assert.equal(s.one("SELECT COUNT(*) n FROM outbox WHERE state='pending'").n,1);
});

test('a stale source archives an unstarted observation but does not replay one that ran',t=>{
  const {s,q,now}=fixture(t),task=s.createTask({title:'t',project:'/tmp',runtime:'codex',owner:'ou_owner'}),hash='a'.repeat(64);
  ensureGroupObservations(s);q.enqueue(event(1_000_001),'platform-event');now(1_000_002);let claim=q.claim();
  const decision={kind:'followup',replyNeeded:true,eventHash:hash,evidence:[{id:'om_source',hash}],complete:true,
    target:{kind:'task',root:'om_root',task:task.id}};q.remember('om_a',claim.claim_token,decision);
  const job=s.queue(task.id,'group-observation',{observation:true,referenceOnly:true,observationMessage:'om_a'});
  s.run('INSERT INTO group_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)','cli_a','oc_a','om_a',task.id,'om_root','ou_user','user',1_000_001,
    hash,hash,JSON.stringify([{message:'om_source',hash}]),'om_a',job,'queued',1_000_002);
  assert.equal(q.invalidate('om_a',{token:claim.claim_token}).status,'reclassify');
  assert.equal(s.one('SELECT id FROM jobs WHERE id=?',job),undefined);assert.equal(s.one('SELECT job FROM awareness_invalidated').job,job);
  claim=q.claim();q.remember('om_a',claim.claim_token,decision);
  const running=s.queue(task.id,'group-observation',{observation:true,referenceOnly:true,observationMessage:'om_a'});
  s.run("UPDATE jobs SET state='running' WHERE id=?",running);
  s.run('INSERT INTO group_observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)','cli_a','oc_a','om_a',task.id,'om_root','ou_user','user',1_000_001,
    hash,hash,JSON.stringify([{message:'om_source',hash}]),'om_a',running,'queued',1_000_002);
  assert.equal(q.invalidate('om_a',{token:claim.claim_token}).status,'blocked');
  assert.equal(s.one('SELECT state FROM jobs WHERE id=?',running).state,'running');
  assert.equal(s.one('SELECT state FROM awareness_intake').state,'blocked');
});

test('an attempted outbox is never reset or sent with a new UUID on uncertain state',t=>{
  const {s,q,now}=fixture(t),e=event(1_000_001);q.enqueue(e,'platform-event');now(1_000_002);
  const job=q.claim(),out=q.finish(e.id,{token:job.claim_token,reply:'原答复'}).outbox;
  s.run('UPDATE outbox SET attempts=1 WHERE id=?',out);
  assert.equal(q.invalidate(e.id,{outboxId:out}).status,'uncertain-send');
  assert.equal(s.one('SELECT state FROM outbox WHERE id=?',out).state,'pending');
  assert.equal(s.one('SELECT outbox FROM awareness_intake').outbox,out);
});
