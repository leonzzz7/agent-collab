import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {cancelCrossGroup} from '../lib/cross-group.mjs';
import {queueReassignedCrossResult} from '../lib/cross-result-reassignment.mjs';
import {readReassignmentPlatform} from '../lib/reassignment-platform.mjs';

const config={appId:'cli_retention',chatId:'oc_origin',chatType:'group',owner:'ou_owner',botId:'ou_bot',project:'/tmp',runtime:'codex'};
const first='https://github.com/example/repo/pull/121',second='https://github.com/example/repo/pull/124';
const body='PR #124 的私有协作结果 '+second+'，需要核对。';
const output={session:'original-session',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,
  collaborationResults:[{message:'om_review',disposition:'reply',reply:'发现风险，需要本人处理。',reason:'风险'}]})};

async function fixture(t,{runner}={}){
  const store=new Store(':memory:'),raw=new Map(),sent=[];
  const transport={async getMessage(id){const value=raw.get(id);if(!value)throw Error('missing');return structuredClone(value);},
    async ownerMember(){return true;},async send(out){sent.push(out);return 'om_delivered_'+sent.length;}};
  const service=new Service(store,transport,config,runner||(async()=>output));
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
  raw.set(event.id,{message_id:event.id,chat_id:event.chat,root_id:event.root,parent_id:event.parent,create_time:String(event.created),
    msg_type:'text',sender:{sender_type:'app',id:'cli_peer',open_bot_id:event.sender},body:{content:JSON.stringify({text:body})}});
  raw.set('om_right',{message_id:'om_right',chat_id:'oc_team',create_time:String(now-2000),msg_type:'text',
    sender:{sender_type:'app',id:config.appId,open_bot_id:config.botId},mentions:[{id:{open_id:event.sender}}],
    body:{content:JSON.stringify({text:'请评审 PR #124 '+second})}});
  service.isolation.quarantine(source,{root:'om_origin_a',target_root:event.root},event,{text:body,partial:false},{notify:false});
  const out=store.send('oc_team',null,'邀请');store.run("UPDATE outbox SET state='sent',remote='om_right' WHERE id=?",out);
  store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,'om_origin_b','ex_target','ou_peer','open','request',null,1,now+600000,'hash');
  store.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
    VALUES(?,?,?,?,?,?,'registered',?,?,?)`,config.appId,out,config.chatId,'om_origin_b','ex_target','ou_peer','om_right','oc_team','om_right');
  store.run('INSERT INTO conversation_participants VALUES(?,?)',out,'ou_peer');
  const record={app:config.appId,source_chat:event.chat,source_message:event.id,source_root:event.root,sender:event.sender,
    sender_type:event.senderType,source_parent:event.parent,source_created:event.created,target_remote_root:'om_right',owner:config.owner,body,partial:0};
  const snapshot=await readReassignmentPlatform({transport,config,record,invitationId:'om_right',targetChat:'oc_team',targetSubject:second,
    canAccess:chat=>chat==='oc_team',sinceFor:()=>0});
  const queued=queueReassignedCrossResult({store,service},{message:event.id,targetTask:target.id,targetOutbox:out,
    event:snapshot.event,conclusion:snapshot.conclusion,targetHash:snapshot.targetHash,
    authorization:{kind:'local-owner',owner:config.owner,requestId:'retention-test'},now});
  return {store,service,transport,raw,sent,source,target,queued,event,out};
}

test('source removal clears only this pending reassignment and its private copies',async t=>{
  const f=await fixture(t),other=f.store.createTask({title:'unrelated',project:config.project,runtime:config.runtime,owner:config.owner});
  const otherJob=f.store.queue(other.id,'conversation',{event:{text:'other task private content'}}),otherOut=f.store.send('oc_else','om_other','other output');
  const beforeOther=f.store.one('SELECT * FROM jobs WHERE id=?',otherJob);
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');
  const job=f.store.one('SELECT * FROM jobs WHERE id=?',f.queued.job);
  assert.equal(job.state,'cancelled');assert.ok(!job.input.includes(body));assert.equal(job.progress,null);
  assert.equal(f.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',config.appId,f.event.id),undefined);
  const obligation=f.store.one('SELECT * FROM collaboration_obligations WHERE task=?',f.target.id);
  assert.equal(obligation.state,'cancelled');assert.equal(obligation.body,'');
  assert.equal(f.store.one('SELECT body FROM task_result_quarantine WHERE message=?',f.event.id).body,'');
  assert.deepEqual(f.store.one('SELECT * FROM jobs WHERE id=?',otherJob),beforeOther);
  assert.equal(f.store.one('SELECT body FROM outbox WHERE id=?',otherOut).body,'other output');
});

test('source removal cancels and clears unsent owner outbox and prepared card',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;
  const out=f.store.one("SELECT * FROM outbox WHERE state='pending'");assert.ok(out);
  f.store.run('UPDATE outbox SET presentation=?,reply_quote=? WHERE id=?',body,body,out.id);
  f.store.run('INSERT INTO meta VALUES(?,?)','outbox:presentation:'+out.id,JSON.stringify({content:body}));
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');
  const after=f.store.one('SELECT * FROM outbox WHERE id=?',out.id);
  assert.equal(after.state,'cancelled');assert.equal(after.body,'');assert.equal(after.presentation,null);assert.equal(after.reply_quote,null);
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','outbox:presentation:'+out.id),undefined);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'cancelled');
  await f.service.flush();assert.equal(f.sent.length,0);
});

test('a proven owner delivery remains task history and is never reclassified',async t=>{
  const f=await fixture(t);await f.service.tick();await f.service.flush();
  assert.equal(f.sent.length,1);
  const out=f.store.one("SELECT * FROM outbox WHERE owner_report=1 AND state='sent'");assert.ok(out.remote);
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'done');
  assert.equal(f.store.one('SELECT input FROM jobs WHERE id=?',f.queued.job).input,'{}');
  assert.equal(f.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',config.appId,f.event.id),undefined);
  assert.equal(f.store.one('SELECT body FROM collaboration_obligations WHERE task=?',f.target.id).body,'');
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'sent');
  assert.ok(f.store.one('SELECT body FROM outbox WHERE id=?',out.id).body);
  assert.equal(f.store.one('SELECT body FROM task_result_quarantine WHERE message=?',f.event.id).body,'');
});

test('only the running reassignment is aborted, and a late result cannot write or notify',async t=>{
  let started,release;const waiting=new Promise(resolve=>{started=resolve;}),blocked=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{runner:async()=>{started();await blocked;return output;}});
  const unrelated=f.store.createTask({title:'unrelated',project:config.project,runtime:config.runtime,owner:config.owner});
  const otherController=new AbortController();f.service.active.set(unrelated.id,otherController);
  const tick=f.service.tick();await waiting;
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'running');
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');
  assert.equal(f.service.active.get(f.target.id).signal.aborted,true);assert.equal(otherController.signal.aborted,false);
  release();await tick;await f.service.flush();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'cancelled');
  assert.equal(f.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',config.appId,f.event.id),undefined);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE owner_report=1").length,0);assert.equal(f.sent.length,0);
});

test('an in-flight or previously attempted owner outbox is cleared and marked uncertain',async t=>{
  const f=await fixture(t),flush=f.service.flush.bind(f.service);f.service.flush=async()=>{};
  await f.service.tick();f.service.flush=flush;
  const out=f.store.one("SELECT * FROM outbox WHERE state='pending'");assert.ok(out);
  // A request may already be in flight even though attempts is still zero.
  f.service.sendingOutbox=out.id;
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');
  const after=f.store.one('SELECT * FROM outbox WHERE id=?',out.id);
  assert.equal(after.state,'uncertain');assert.equal(after.body,'');assert.equal(after.remote,null);
  f.service.sendingOutbox=null;await f.service.flush();assert.equal(f.sent.length,0);
});

test('an aborted running reassignment cannot emit a late error notification',async t=>{
  let started;const waiting=new Promise(resolve=>{started=resolve;});
  const f=await fixture(t,{runner:async(_task,_kind,_prompt,{signal})=>{
    started();await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true}));
  }});
  const tick=f.service.tick();await waiting;
  cancelCrossGroup({store:f.store,service:f.service},'oc_team');await tick;await f.service.flush();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.queued.job).state,'cancelled');
  assert.equal(f.store.all("SELECT * FROM outbox WHERE owner_report=1").length,0);assert.equal(f.sent.length,0);
});
