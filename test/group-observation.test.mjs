import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {Store,ownerInstruction} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {admitObservation,loadObservation,completeObservation,cancelObservation,loadEvaluatedObservation,consumeEvaluatedObservation} from '../lib/group-observation.mjs';

const config={appId:'cli_obs',chatId:'oc_group',chatType:'group',owner:'ou_owner',botId:'ou_bot',runtime:'codex',project:tmpdir()};
const subject='https://github.com/example/project/pull/17';
function raw(id,text,{sender='ou_owner',type='user',root=null,chat=config.chatId,created=Date.now(),updated='0'}={}){
  return {message_id:id,chat_id:chat,create_time:String(created),update_time:updated,root_id:root,
    msg_type:'text',sender:type==='app'?{sender_type:'app',open_bot_id:sender,id:'cli_peer'}:{sender_type:'user',id:sender},
    body:{content:JSON.stringify({text})}};
}
function setup(t){
  const store=new Store(':memory:'),conversations=new Conversations(store,config),messages=new Map();
  t.after(()=>store.close());
  const task=store.createTask({title:'review '+subject,project:config.project,runtime:config.runtime,owner:config.owner});
  store.run('UPDATE tasks SET session=? WHERE id=?','session_17',task.id);
  const root='om_original';
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
  conversations.record({app:config.appId,chat:config.chatId,id:root,sender:config.owner,senderType:'user'},root,'请检查 '+subject);
  const timestamp=Date.now();
  messages.set(root,raw(root,'请检查 '+subject,{created:timestamp-1000}));
  messages.set('om_source',raw('om_source','请确认 PR17 的内容 '+subject,{sender:config.botId,type:'app',root,created:timestamp-500}));
  messages.set('om_current',raw('om_current','已经处理完了',{sender:'ou_peer',created:timestamp}));
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_current',sender:'ou_peer',senderType:'user',
    created:timestamp,source:'platform-event',text:'已被平台回读替代'};
  const transport={async getMessage(id){const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);}};
  const args={store,config,transport,taskId:task.id,event,evidence:['om_source'],classificationId:'classification-1'};
  return {store,task,root,event,messages,transport,args};
}

test('verified inferred observation queues metadata-only, non-authorizing job once',async t=>{
  const f=setup(t),stage=f.store.queue(f.task.id,'conversation',{continuationOf:'earlier',event:{sender:config.owner,senderType:'user'}});
  const result=await admitObservation(f.args),again=await admitObservation(f.args);
  assert.equal(result.queued,true);assert.equal(again.duplicate,true);assert.equal(again.job,result.job);
  const job=f.store.one('SELECT * FROM jobs WHERE id=?',result.job),input=JSON.parse(job.input);
  assert.equal(job.kind,'group-observation');assert.equal(input.observation,true);assert.equal(input.referenceOnly,true);
  assert.equal(ownerInstruction(input,config.owner),false);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',stage).state,'pending');
  assert.equal(f.store.nextJob().id,result.job,'observation precedes continuation without cancelling it');
  assert.equal(f.store.all('SELECT * FROM job_reactions').length,0);
  assert.equal(f.store.all('SELECT * FROM conversation_messages WHERE id=?',f.event.id).length,0);
  assert.equal(f.store.all('SELECT * FROM conversations WHERE task=?',f.task.id).length,1);
  assert.ok(!job.input.includes('已经处理完了'));
  assert.ok(!JSON.stringify(f.store.all('SELECT * FROM group_observations')).includes('已经处理完了'));
  const loaded=await loadObservation({...f.args,jobId:result.job});
  assert.equal(loaded.groupObservation.association,'inferred');assert.equal(loaded.groupObservation.text,'已经处理完了');
  assert.equal(loaded.groupObservation.sender,'P1');assert.equal(loaded.groupObservation.evidence[0].message,'om_source');
  assert.ok(!JSON.stringify(loaded.groupObservation).includes('ou_peer'));
});

test('rejects forged sender, cross-group, private, stale and ambiguous sources',async t=>{
  const f=setup(t),old=Date.now()-31*60*1000;
  for(const event of [{...f.event,sender:'ou_other'},{...f.event,chat:'oc_other'},
    {...f.event,chatType:'p2p'},{...f.event,privateReply:true},{...f.event,sourceChat:'oc_other'},
    {...f.event,source:'local-cli'},{...f.event,created:old}])await assert.rejects(admitObservation({...f.args,event}));
  const original=f.messages.get('om_source');
  f.messages.set('om_source',raw('om_source','wrong group',{chat:'oc_other',created:Date.now()}));
  await assert.rejects(admitObservation(f.args));f.messages.set('om_source',original);
  f.messages.set('om_other',raw('om_other','不同话题',{created:Date.now()}));
  await assert.rejects(admitObservation({...f.args,evidence:['om_source','om_other']}),/唯一关联/);
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
});

test('does not attach unknown, duplicate or changed task subjects',async t=>{
  const f=setup(t),other=f.store.createTask({title:'other',project:config.project,runtime:config.runtime,owner:config.owner});
  f.store.run('UPDATE tasks SET session=? WHERE id=?','other_session',other.id);
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_other_root',other.id);
  await assert.rejects(admitObservation({...f.args,taskId:other.id}),/对象尚不明确/);
  f.store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+other.id,JSON.stringify({subject}));
  await assert.rejects(admitObservation(f.args),/多个候选/);
  f.store.run('DELETE FROM meta WHERE key=?','task-subject:'+other.id);
  const result=await admitObservation(f.args);
  f.store.run('UPDATE meta SET value=? WHERE key=?',JSON.stringify({subject:'https://github.com/example/project/pull/18'}),'task-subject:'+f.task.id);
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/对象、会话或话题已变化/);
});

test('revalidates edits, deletions, task status and evidence before evaluation',async t=>{
  const f=setup(t),result=await admitObservation(f.args),original=structuredClone(f.messages.get('om_source'));
  f.messages.get('om_source').body.content=JSON.stringify({text:'later edit'});
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/已变化/);
  f.messages.set('om_source',original);f.messages.delete('om_current');
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/unavailable/);
  f.messages.set('om_current',raw('om_current','已经处理完了',{sender:'ou_peer',created:f.event.created}));
  f.store.run("UPDATE tasks SET state='paused' WHERE id=?",f.task.id);
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/不能自动续接/);
  assert.equal(f.store.one('SELECT state FROM group_observations WHERE job=?',result.job).state,'queued');
});

test('only an already running read-only observation can complete without sending task-session prose',async t=>{
  const f=setup(t),result=await admitObservation(f.args),jobId=result.job;
  const output={reply:'',next:null,progress:null,collaborationResults:null,ownerReport:null};
  assert.throws(()=>completeObservation({store:f.store,config,jobId,output}),/状态/);
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",jobId);
  for(const changed of [{reply:'private response'}, {next:{recipient:'ou_peer'}}, {progress:{}}, {collaborationResults:[]}])
    assert.throws(()=>completeObservation({store:f.store,config,jobId,output:{...output,...changed}}),/只读/);
  const done=completeObservation({store:f.store,config,jobId,output:{...output,ownerReport:{reason:'decision',result:'PRIVATE',remaining:'PRIVATE',nextStep:'PRIVATE'}}});
  assert.deepEqual(done,{task:f.task.id,root:f.root,ownerReason:'decision'});
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',jobId).state,'done');
  assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  assert.ok(!JSON.stringify(f.store.all('SELECT * FROM group_observations')).includes('PRIVATE'));
});

test('cancelling while re-reading makes its result unusable',async t=>{
  const f=setup(t),result=await admitObservation(f.args),original=f.transport.getMessage;
  f.transport.getMessage=async id=>{
    if(id==='om_source')cancelObservation({store:f.store,config,message:f.event.id});
    return original(id);
  };
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/已取消或变化/);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',result.job).state,'cancelled');
  assert.equal(cancelObservation({store:f.store,config,message:f.event.id}),false);
});

test('interrupted verified observation returns to pending without changing the task; other jobs stay protected',async t=>{
  const f=setup(t),result=await admitObservation(f.args);
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",result.job);
  assert.equal(f.store.recover(),1);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',result.job).state,'pending');
  assert.equal(f.store.task(f.task.id).state,'ready');
  await loadObservation({...f.args,jobId:result.job});
  f.store.run("UPDATE jobs SET state='running',input='{}' WHERE id=?",result.job);
  assert.equal(f.store.recover(),1);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',result.job).state,'uncertain');
  assert.equal(f.store.task(f.task.id).state,'uncertain');
});

test('requires the same existing owner session before and after source reads',async t=>{
  const f=setup(t);
  f.store.run('UPDATE tasks SET session=NULL WHERE id=?',f.task.id);
  await assert.rejects(admitObservation(f.args),/缺少已绑定的原会话/);
  f.store.run('UPDATE tasks SET session=? WHERE id=?','session_17',f.task.id);
  const result=await admitObservation(f.args);
  f.store.run('UPDATE tasks SET session=? WHERE id=?','different_session',f.task.id);
  await assert.rejects(loadObservation({...f.args,jobId:result.job}),/对象、会话或话题已变化/);
});

test('a durable observation hold blocks only the original task continuations across restart',t=>{
  const directory=mkdtempSync(join(tmpdir(),'observation-hold-')),path=join(directory,'state.sqlite');
  let store=new Store(path);t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  const first=store.createTask({title:'first',project:config.project,runtime:'codex',owner:config.owner});
  const other=store.createTask({title:'other',project:config.project,runtime:'codex',owner:config.owner});
  const held=store.queue(first.id,'conversation',{continuationOf:'prior',event:{sender:config.owner,senderType:'user'}});
  const separate=store.queue(other.id,'conversation',{continuationOf:'prior',event:{sender:config.owner,senderType:'user'}});
  store.run('INSERT INTO meta VALUES(?,?)','observation:hold:'+first.id,'decision');
  store.close();store=new Store(path);
  assert.equal(store.nextJob().id,separate);
  store.run("UPDATE jobs SET state='done' WHERE id=?",separate);
  assert.equal(store.nextJob(),undefined);
  const instruction=store.queue(first.id,'conversation',{event:{sender:config.owner,senderType:'user',source:'owner-confirmation'}});
  assert.equal(store.nextJob().id,instruction);
  store.run("UPDATE jobs SET state='done' WHERE id=?",instruction);
  // A fresh owner instruction may supersede a continuation; for this barrier
  // test preserve the original stage so clearing the hold is observable.
  store.run("UPDATE jobs SET state='pending' WHERE id=?",held);
  assert.equal(store.nextJob(),undefined);
  store.run('DELETE FROM meta WHERE key=?','observation:hold:'+first.id);
  assert.equal(store.nextJob().id,held);
});

async function evaluate(f,args=f.args){
  const result=await admitObservation(args);
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",result.job);
  completeObservation({store:f.store,config,jobId:result.job,
    output:{reply:'',next:null,ownerReport:null,progress:null,collaborationResults:null}});
  return result.job;
}

test('ordinary continuations with no evaluated observation do not acquire a new subject or session requirement',async t=>{
  const f=setup(t),other=f.store.createTask({title:'ordinary task',project:config.project,runtime:config.runtime,owner:config.owner});
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_other_root',other.id);
  assert.equal(await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:other.id,root:'om_other_root'}),null);
});

function continuation(f,observationJob){
  const job=f.store.queue(f.task.id,'conversation',{continuationOf:'prior',observationJob,replyRoot:f.root,
    event:{sender:config.owner,senderType:'user'}});
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",job);return job;
}

test('evaluated observation is re-read for its original task and consumed only with successful phase transaction',async t=>{
  const f=setup(t),observationJob=await evaluate(f);
  const loaded=await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root});
  assert.equal(loaded.job,observationJob);assert.equal(loaded.groupObservation.association,'inferred');
  assert.equal(loaded.groupObservation.text,'已经处理完了');
  assert.equal(f.store.one('SELECT state FROM group_observations WHERE job=?',observationJob).state,'evaluated');
  const phase=continuation(f,observationJob),args={store:f.store,config,taskId:f.task.id,observationJob,continuationJob:phase};
  assert.throws(()=>consumeEvaluatedObservation(args),/同一事务/);
  assert.throws(()=>f.store.tx(()=>{consumeEvaluatedObservation(args);throw Error('rollback');}),/rollback/);
  assert.ok(await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root,observationJob}));
  assert.deepEqual(f.store.tx(()=>consumeEvaluatedObservation(args)),{consumed:true});
  assert.equal(await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root}),null);
  await assert.rejects(loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root,observationJob}),{code:'OBSERVATION_STALE'});
  assert.equal(f.store.one('SELECT state FROM group_observations WHERE job=?',observationJob).state,'evaluated','report remains independently deliverable');
});

test('evaluated observations retain ordering and cannot be consumed by another continuation',async t=>{
  const f=setup(t),first=await evaluate(f),created=f.event.created+1;
  const event={...f.event,id:'om_current2',created};
  f.messages.set(event.id,raw(event.id,'后续补充',{sender:'ou_peer',created}));
  const second=await evaluate(f,{...f.args,event,classificationId:'classification-2'});
  assert.equal((await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root})).job,first);
  assert.equal((await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root,observationJob:second})).job,second,
    'a recovery explicitly keeps its previously bound source');
  const phase=continuation(f,first);
  f.store.tx(()=>consumeEvaluatedObservation({store:f.store,config,taskId:f.task.id,observationJob:first,continuationJob:phase}));
  assert.equal((await loadEvaluatedObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root})).job,second);
  const fake=continuation(f,second);
  assert.throws(()=>f.store.tx(()=>consumeEvaluatedObservation({store:f.store,config,taskId:f.task.id,observationJob:first,continuationJob:fake})),/其他阶段|不匹配/);
  assert.throws(()=>f.store.tx(()=>consumeEvaluatedObservation({store:f.store,config,taskId:f.task.id,observationJob:second,continuationJob:phase})),/不匹配/);
});

test('continuation revalidation distinguishes changed, deleted, unavailable and rebound evidence',async t=>{
  const f=setup(t),observationJob=await evaluate(f),args={store:f.store,config,transport:f.transport,taskId:f.task.id,root:f.root,observationJob};
  const original=structuredClone(f.messages.get('om_current'));
  f.messages.get('om_current').body.content=JSON.stringify({text:'修改后'});
  await assert.rejects(loadEvaluatedObservation(args),{code:'OBSERVATION_STALE'});
  f.messages.set('om_current',original);
  const get=f.transport.getMessage;f.transport.getMessage=async()=>{throw Error('network');};
  await assert.rejects(loadEvaluatedObservation(args),{code:'OBSERVATION_UNAVAILABLE'});
  f.transport.getMessage=async()=>{const error=Error('deleted');error.code='MESSAGE_DELETED';throw error;};
  await assert.rejects(loadEvaluatedObservation(args),{code:'OBSERVATION_STALE'});
  f.transport.getMessage=get;
  f.store.run('UPDATE tasks SET session=? WHERE id=?','new_session',f.task.id);
  await assert.rejects(loadEvaluatedObservation(args),{code:'OBSERVATION_BINDING'});
  f.store.run('UPDATE tasks SET session=? WHERE id=?','session_17',f.task.id);
  f.store.run('INSERT INTO meta VALUES(?,?)','observation:hold:'+f.task.id,'pending');
  await assert.rejects(loadEvaluatedObservation(args),{code:'OBSERVATION_HELD'});
  assert.equal(f.store.one('SELECT state FROM group_observations WHERE job=?',observationJob).state,'evaluated');
});

test('unbound, wrong-root, third-party and non-running phases cannot consume an observation',async t=>{
  const f=setup(t),observationJob=await evaluate(f);
  const args={store:f.store,config,taskId:f.task.id,observationJob,continuationJob:continuation(f,observationJob)};
  const old=f.store.one('SELECT input FROM jobs WHERE id=?',args.continuationJob).input;
  for(const change of [{observationJob:'wrong'}, {replyRoot:'om_other'}, {event:{sender:'ou_other',senderType:'user'}}, {continuationOf:null}]){
    f.store.run('UPDATE jobs SET input=? WHERE id=?',JSON.stringify({...JSON.parse(old),...change}),args.continuationJob);
    assert.throws(()=>f.store.tx(()=>consumeEvaluatedObservation(args)),/不匹配/);
  }
  f.store.run('UPDATE jobs SET input=?,state=? WHERE id=?',old,'pending',args.continuationJob);
  assert.throws(()=>f.store.tx(()=>consumeEvaluatedObservation(args)),/不匹配/);
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,0);
});
