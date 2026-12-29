import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {admitObservation} from '../lib/group-observation.mjs';
import {executeGroupObservation,flushObservationReports,blockObservation,verifyObservationReport} from '../lib/group-observation-execution.mjs';

const config={appId:'cli_obs',chatId:'oc_group',chatType:'group',owner:'ou_owner',botId:'ou_bot',runtime:'codex',project:tmpdir()};
const subject='https://github.com/example/project/pull/17';
function raw(id,text,{sender='ou_owner',type='user',root=null,chat=config.chatId,created=Date.now(),updated='0'}={}){
  return {message_id:id,chat_id:chat,create_time:String(created),update_time:updated,root_id:root,
    msg_type:'text',sender:type==='app'?{sender_type:'app',open_bot_id:sender,id:'cli_peer'}:{sender_type:'user',id:sender},
    body:{content:JSON.stringify({text})}};
}
async function setup(t,{member=true}={}){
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
  messages.set('om_current',raw('om_current','PR17 复核通过，等待负责人决定',{sender:'ou_peer',created:timestamp}));
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_current',sender:'ou_peer',senderType:'user',
    created:timestamp,source:'platform-event',text:'平台回读内容'};
  let allowed=member;
  const transport={async getMessage(id){const value=messages.get(id);if(!value){const error=Error('deleted');error.code='MESSAGE_DELETED';throw error;}return structuredClone(value);},
    async ownerMember(chat,owner){assert.equal(chat,config.chatId);assert.equal(owner,config.owner);return allowed;}};
  const admitted=await admitObservation({store,config,transport,taskId:task.id,event,evidence:['om_source'],classificationId:'classification-1'});
  store.run("UPDATE jobs SET state='running' WHERE id=?",admitted.job);
  return {store,task,root,event,messages,transport,job:store.one('SELECT * FROM jobs WHERE id=?',admitted.job),setMember:x=>allowed=x};
}
const output=ownerReport=>({reply:'',next:null,ownerReport,progress:null,collaborationResults:null});
const report=reason=>({reason,result:'PRIVATE_RESULT',remaining:'PRIVATE_REMAINING',nextStep:'PRIVATE_NEXT'});
const response=(task,data)=>({session:task.session,sourceSession:task.session,evaluationThread:'fork_17',completed:true,clientRequests:[],toolFree:true,text:JSON.stringify(data)});
const run=(f,runner)=>executeGroupObservation({store:f.store,config,transport:f.transport,job:f.job,runner});

test('runs in the original session read-only with only the verified public observation and no output',async t=>{
  const f=await setup(t);
  const result=await run(f,async(task,kind,prompt,opts)=>{
    assert.equal(task.session,'session_17');assert.equal(kind,'group-observation');assert.equal(opts.referenceOnly,true);
    const data=JSON.parse(prompt);assert.deepEqual(Object.keys(data),['groupObservation']);
    assert.equal(data.groupObservation.association,'inferred');assert.equal(data.groupObservation.message,'om_current');
    return response(task,output(null));
  });
  assert.equal(result.ownerReport,'none');assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job.id).state,'done');
  assert.equal(f.store.task(f.task.id).session,'session_17','the ephemeral fork is never saved as the original task session');
  assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  assert.equal((await run(f,async()=>{throw Error('must not run twice');})).duplicate,true);
});

test('owner decisions atomically hold the existing phase and queue one public-source-only report',async t=>{
  const f=await setup(t),phase=f.store.queue(f.task.id,'conversation',{continuationOf:'old',event:{sender:config.owner,senderType:'user'}});
  const result=await run(f,async task=>response(task,output(report('decision'))));
  assert.equal(result.ownerReport,'queued');assert.ok(result.outbox);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
  assert.equal(f.store.nextJob(),undefined,'the held phase cannot run');
  assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.task.id));
  const out=f.store.one('SELECT * FROM outbox WHERE id=?',result.outbox);
  assert.equal(out.root,f.root);assert.equal(out.owner_report,1);
  assert.match(out.body,/PR17 复核通过/);assert.match(out.body,/om_current/);assert.match(out.body,/决定/);
  assert.ok(!out.body.includes('PRIVATE_RESULT')&&!out.body.includes('PRIVATE_NEXT'));
  assert.equal(f.store.task(f.task.id).state,'ready');
  assert.equal((await run(f,async()=>{throw Error('duplicate');})).duplicate,true);
  assert.equal(f.store.all('SELECT * FROM outbox').length,1);
});

test('all reasons report in the original topic without copying task-session prose',async t=>{
  for(const reason of ['progress','unblocked','sensitive']){
    const f=await setup(t),result=await run(f,async task=>response(task,output(report(reason))));
    assert.equal(result.ownerReport,'queued',reason);
    const out=f.store.one('SELECT * FROM outbox WHERE id=?',result.outbox);
    assert.equal(out.root,f.root);assert.equal(out.owner_report,1);
    assert.ok(!out.body.includes('PRIVATE_'),reason);
    assert.equal(!!f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.task.id),reason==='sensitive');
  }
});

test('missing owner membership persists a hold and retries only the report after membership returns',async t=>{
  const f=await setup(t,{member:false}),result=await run(f,async task=>response(task,output(report('sensitive'))));
  assert.equal(result.ownerReport,'pending');assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.task.id));
  assert.equal(f.store.one('SELECT state FROM group_observation_reports WHERE job=?',f.job.id).state,'pending');
  assert.deepEqual(await flushObservationReports({store:f.store,config,transport:f.transport}),{queued:0});
  f.setMember(true);
  assert.deepEqual(await flushObservationReports({store:f.store,config,transport:f.transport}),{queued:1});
  assert.deepEqual(await flushObservationReports({store:f.store,config,transport:f.transport}),{queued:0});
  const out=f.store.one('SELECT * FROM outbox');assert.equal(out.owner_report,1);assert.equal(out.root,f.root);
  assert.ok(!out.body.includes('PRIVATE_'));
});

test('a withdrawn pending source is reported as unavailable without reviving old content',async t=>{
  const f=await setup(t,{member:false});await run(f,async task=>response(task,output(report('decision'))));
  f.messages.delete('om_current');f.setMember(true);
  assert.deepEqual(await flushObservationReports({store:f.store,config,transport:f.transport}),{queued:1});
  const out=f.store.one('SELECT body FROM outbox');assert.match(out.body,/修改或撤回/);
  assert.ok(!out.body.includes('PR17 复核通过'));
  assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.task.id));
  const full=f.store.one('SELECT * FROM outbox');
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out:full}),{applicable:true,status:'ok'});
});

test('the first report send rechecks the same public message and evidence without replacing the outbox',async t=>{
  const f=await setup(t),result=await run(f,async task=>response(task,output(report('decision'))));
  const out=f.store.one('SELECT * FROM outbox WHERE id=?',result.outbox);
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'ok'});
  const original=structuredClone(f.messages.get('om_current'));
  f.messages.get('om_current').body.content=JSON.stringify({text:'后续编辑'});
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'stale'});
  f.messages.set('om_current',original);f.messages.delete('om_source');
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'stale'});
  f.transport.getMessage=async()=>{throw Error('network unavailable');};
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'retry'});
  assert.equal(f.store.all('SELECT * FROM outbox').length,1);
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'pending');
});

test('an exhausted observation preserves the original task, holds its pending phase and reports the actual block once',async t=>{
  const f=await setup(t),phase=f.store.queue(f.task.id,'conversation',{continuationOf:'old',event:{sender:config.owner,senderType:'user'}});
  const result=await blockObservation({store:f.store,config,transport:f.transport,jobId:f.job.id});
  assert.equal(result.blocked,true);assert.equal(result.held,true);assert.equal(result.ownerReport,'queued');
  assert.equal(f.store.task(f.task.id).state,'ready');assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
  assert.equal(f.store.nextJob(),undefined);assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job.id).state,'failed');
  const out=f.store.one('SELECT * FROM outbox WHERE id=?',result.outbox);
  assert.equal(out.root,f.root);assert.equal(out.owner_report,1);assert.match(out.body,/关联反馈暂未能核实/);
  assert.ok(!out.body.includes('PR17 复核通过'));
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'ok'});
  assert.deepEqual(await blockObservation({store:f.store,config,transport:f.transport,jobId:f.job.id}),{blocked:true,duplicate:true});
  assert.equal(f.store.all('SELECT * FROM outbox').length,1);
});

test('blocked observation with unverified membership persists a pending notice for later delivery',async t=>{
  const f=await setup(t,{member:false}),phase=f.store.queue(f.task.id,'conversation',{continuationOf:'old',event:{sender:config.owner,senderType:'user'}});
  const result=await blockObservation({store:f.store,config,transport:f.transport,jobId:f.job.id});
  assert.equal(result.ownerReport,'pending');assert.equal(result.held,true);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
  f.messages.delete('om_current');f.setMember(true);
  assert.deepEqual(await flushObservationReports({store:f.store,config,transport:f.transport}),{queued:1});
  const out=f.store.one('SELECT * FROM outbox');assert.match(out.body,/关联反馈暂未能核实/);
  assert.deepEqual(await verifyObservationReport({store:f.store,config,transport:f.transport,out}),{applicable:true,status:'ok'});
});

test('changed source, task session and invalid model effects cannot complete or send',async t=>{
  const f=await setup(t);
  await assert.rejects(run(f,async task=>{f.messages.get('om_current').body.content=JSON.stringify({text:'已更改'});return response(task,output(null));}),/已变化/);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job.id).state,'running');
  assert.equal(f.store.task(f.task.id).state,'ready');assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  f.messages.set('om_current',raw('om_current','PR17 复核通过，等待负责人决定',{sender:'ou_peer',created:f.event.created}));
  for(const altered of [{reply:'公开私有输出'},{next:{recipient:'ou_peer'}},{progress:{}},{collaborationResults:[]},
    {ownerReport:{reason:'decision',result:'missing fields'}}]){
    await assert.rejects(run(f,async task=>response(task,{...output(null),...altered})),/群观察/);
  }
  await assert.rejects(run(f,async task=>({...response(task,output(null)),session:'other_session'})),/回执/);
  await assert.rejects(run(f,async task=>({...response(task,output(null)),sourceSession:'other_session'})),/回执/);
  await assert.rejects(run(f,async task=>({...response(task,output(null)),evaluationThread:task.session})),/回执/);
  await assert.rejects(run(f,async task=>({...response(task,output(null)),clientRequests:['item/tool/call']})),/回执/);
  await assert.rejects(run(f,async task=>({...response(task,output(null)),toolFree:false})),/回执/);
  await assert.rejects(run(f,async task=>({...response(task,output(null)),presentation:{steps:[{label:'执行命令'}]}})),/回执/);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job.id).state,'running');
  assert.equal(f.store.task(f.task.id).state,'ready');assert.equal(f.store.all('SELECT * FROM outbox').length,0);
});
