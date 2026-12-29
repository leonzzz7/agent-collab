import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {AwarenessQueue} from '../lib/awareness-queue.mjs';
import {flushBlockedBarriers,verifyBarrierReport} from '../lib/awareness-blocked.mjs';

const config={appId:'cli_blocked',chatId:'oc_team',chatType:'group',botId:'ou_bot',owner:'ou_owner',
  project:'/tmp',runtime:'codex',since:1};
const incoming={app:config.appId,chat:config.chatId,chatType:'group',id:'om_feedback',
  sender:'ou_peer',senderType:'user',created:1000001,text:'这段反馈正文不得被通知复制'};

function fixture(t,{member=true,sendFailure=false}={}){
  let now=1000000,allowed=member;const store=new Store(':memory:'),sent=[];
  const transport={async ownerMember(chat,owner){assert.equal(chat,config.chatId);assert.equal(owner,config.owner);return allowed;},
    async send(out){sent.push(out);if(sendFailure)throw Error('outcome unknown');return 'om_receipt';}};
  const service=new Service(store,transport,config);service.awareness={stop(){}};
  const queue=new AwarenessQueue(store,config,{clock:()=>now,ttlMs:100000,leaseMs:1000});
  const task=store.createTask({title:'original',project:config.project,runtime:'codex',owner:config.owner});
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_root',task.id);
  const phase=store.queue(task.id,'conversation',{continuationOf:'prior'});
  store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,'om_root',
    'ex','ou_peer','open','sent',null,1,1100000,'hash');
  const out=store.send(config.chatId,'om_root','问题');store.run("UPDATE outbox SET state='sent',remote='om_question' WHERE id=?",out);
  store.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat) VALUES(?,?,?,?,?,?,?,?,?)',
    config.appId,out,config.chatId,'om_root','ex','ou_peer','topic','om_question',config.chatId);
  assert.equal(queue.enqueue(incoming,'platform-event').accepted,true);
  assert.equal(store.one('SELECT state FROM awareness_intake_barriers').state,'pending');
  const flush=()=>flushBlockedBarriers({store,config,transport});
  const report=()=>store.one('SELECT * FROM awareness_barrier_reports');
  const outbox=()=>store.one('SELECT * FROM outbox WHERE id=?',report().outbox);
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  return {store,service,queue,task,phase,sent,transport,flush,report,outbox,
    setTime:n=>now=n,setMember:value=>allowed=value};
}

test('expired registered feedback holds only its original phase and queues one source-only topic report',async t=>{
  const f=fixture(t);f.setTime(1100002);f.queue.sweep();
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers').state,'blocked');
  assert.equal(f.store.nextJob(),undefined);assert.deepEqual(await f.flush(),{queued:1});
  assert.deepEqual(await f.flush(),{queued:0});
  const out=f.outbox();assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_root');assert.equal(out.owner_report,1);
  assert.match(out.body,/om_feedback/);assert.ok(!out.body.includes(incoming.text));
  assert.deepEqual(await verifyBarrierReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'ok'});
  await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'sent');
  assert.equal(f.store.all('SELECT * FROM awareness_barrier_reports').length,1);
});

test('unverified owner membership prevents queueing and is checked again before sending',async t=>{
  const f=fixture(t,{member:false});f.setTime(1100002);f.queue.sweep();
  assert.deepEqual(await f.flush(),{queued:0});assert.equal(f.store.all('SELECT * FROM awareness_barrier_reports').length,0);
  f.setMember(true);assert.deepEqual(await f.flush(),{queued:1});const out=f.outbox();
  f.setMember(false);
  assert.deepEqual(await verifyBarrierReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'retry'});
  await f.service.flush();assert.equal(f.sent.length,0);assert.equal(f.outbox().state,'pending');
});

test('releasing the barrier invalidates its unsent notification',async t=>{
  const f=fixture(t);f.setTime(1100002);f.queue.sweep();await f.flush();const out=f.outbox();
  f.store.run("UPDATE awareness_intake_barriers SET state='released' WHERE message=?",incoming.id);
  assert.deepEqual(await verifyBarrierReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'stale'});
  await f.service.flush();assert.equal(f.sent.length,0);assert.equal(f.outbox().state,'cancelled');
  assert.equal(f.report().state,'cancelled');
});

test('uncertain report delivery retains the original UUID and never sends twice',async t=>{
  const f=fixture(t,{sendFailure:true});f.setTime(1100002);f.queue.sweep();await f.flush();const out=f.outbox();
  await f.service.flush();assert.equal(f.sent.length,1);assert.equal(f.outbox().attempts,1);
  await f.service.flush();await f.service.flush();assert.equal(f.sent.length,1);
  assert.equal(f.outbox().id,out.id);assert.equal(f.outbox().state,'uncertain');assert.equal(f.report().state,'uncertain');
  assert.deepEqual(await f.flush(),{queued:0});assert.equal(f.store.all('SELECT * FROM awareness_barrier_reports').length,1);
});

test('classification crossing the TTL blocks the registered continuation and notifies in the original topic',async t=>{
  const f=fixture(t);f.setTime(1000002);const claim=f.queue.claim();assert.ok(claim);
  f.setTime(1100002);
  assert.deepEqual(f.queue.finish(incoming.id,{token:claim.claim_token,reply:'迟到结果'}),{finished:false,expired:true});
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers').state,'blocked');
  assert.equal(f.store.nextJob(),undefined);assert.deepEqual(await f.flush(),{queued:1});
  assert.equal(f.outbox().root,'om_root');assert.ok(!f.outbox().body.includes('迟到结果'));
});

test('withdrawn registered feedback blocks its continuation and reports its source once',async t=>{
  const f=fixture(t);f.setTime(1000002);const claim=f.queue.claim();assert.ok(claim);
  assert.deepEqual(f.queue.invalidate(incoming.id,{token:claim.claim_token,deleted:true}),{status:'deleted'});
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers').state,'blocked');
  assert.equal(f.store.nextJob(),undefined);assert.deepEqual(await f.flush(),{queued:1});
  assert.deepEqual(await f.flush(),{queued:0});assert.match(f.outbox().body,/om_feedback/);
});
