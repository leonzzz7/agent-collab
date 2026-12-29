import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {admitObservation} from '../lib/group-observation.mjs';
import {executeGroupObservation} from '../lib/group-observation-execution.mjs';

const config={appId:'cli_awareness_continuation',chatId:'oc_team',chatType:'group',owner:'ou_owner',
  botId:'ou_bot',project:tmpdir(),runtime:'codex',model:'test',executionMode:'reviewed-autonomy'};
const subject='https://github.com/example/project/pull/17';
const event=(id,text,extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',id,
  sender:config.owner,senderType:'user',mentioned:true,text,created:Date.now()+1,...extra});
const raw=(id,text,{sender=config.owner,type='user',root=null,created=Date.now()}={})=>({
  message_id:id,chat_id:config.chatId,create_time:String(created),root_id:root,msg_type:'text',
  sender:type==='app'?{sender_type:'app',open_bot_id:sender,id:'cli_bot'}:{sender_type:'user',id:sender},
  body:{content:JSON.stringify({text})}
});
const checkpoint=(status='continue')=>({status,summary:'阶段已核验',completed:[{step:'核验',evidence:'结果已查证'}],
  remaining:status==='continue'?['按已有授权完成剩余步骤并告知']:[],uncertain:[]});
const result=(reply,progress)=>({session:'owner-session',text:JSON.stringify({reply,next:null,ownerReport:null,progress,collaborationResults:null})});

function fixture(t,{onContinuation}={}){
  const store=new Store(':memory:'),messages=new Map(),calls=[],sent=[];
  const transport={
    async getMessage(id){const row=messages.get(id);if(!row){const e=Error('deleted');e.code='MESSAGE_DELETED';throw e;}return structuredClone(row);},
    async ownerMember(){return true;},async send(out){sent.push(out);return 'om_sent_'+sent.length;}
  };
  const service=new Service(store,transport,config,async(task,kind,prompt,options)=>{
    calls.push({task:task.id,kind,prompt,referenceOnly:options.referenceOnly});
    if(kind==='group-observation')return {session:task.session,sourceSession:task.session,evaluationThread:'isolated-fork',
      completed:true,clientRequests:[],toolFree:true,text:JSON.stringify({reply:'',next:null,progress:null,
        collaborationResults:null,ownerReport:null})};
    options.onSession?.('owner-session');
    if(calls.length===1)return result('',checkpoint());
    if(onContinuation){const override=await onContinuation({task,prompt,options,messages});if(override)return override;}
    return result('剩余步骤完成',checkpoint('complete'));
  });
  // This fixture exercises the service boundary; no platform or timer is active.
  service.awareness={stop(){}};
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  return {store,service,transport,messages,calls,sent};
}

async function prepare(t,options={}){
  const f=fixture(t,options),root='om_owner_request',created=Date.now();
  const request=event(root,'请处理 '+subject,{created});
  f.messages.set(root,raw(root,request.text,{created}));
  const receive=f.service.receive(request);assert.ok(receive.task);
  await f.service.tick();
  const task=f.store.task(receive.task);
  assert.equal(task.session,'owner-session');
  const source='om_question',message='om_feedback';
  f.messages.set(source,raw(source,'请核对 '+subject,{sender:config.botId,type:'app',root,created:created+1}));
  f.messages.set(message,raw(message,'已完成复核，证据为检查记录',{sender:'ou_peer',created:created+2}));
  const incoming=event(message,'已完成复核，证据为检查记录',{
    sender:'ou_peer',mentioned:false,created:created+2,source:'platform-event'});
  const admitted=await admitObservation({store:f.store,config,transport:f.transport,taskId:task.id,
    event:incoming,evidence:[source],classificationId:'classification'});
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",admitted.job);
  const observe=async ownerReport=>executeGroupObservation({store:f.store,config,transport:f.transport,
    job:f.store.one('SELECT * FROM jobs WHERE id=?',admitted.job),runner:async(original,kind,prompt,opts)=>{
      assert.equal(kind,'group-observation');assert.equal(opts.referenceOnly,true);
      assert.equal(original.session,'owner-session');assert.equal(JSON.parse(prompt).groupObservation.message,message);
      return {session:original.session,sourceSession:original.session,evaluationThread:'isolated-fork',
        completed:true,clientRequests:[],toolFree:true,text:JSON.stringify({reply:'',next:null,progress:null,
          collaborationResults:null,ownerReport})};
    }});
  return {...f,task,root,source,message,admitted,observe};
}

test('verified feedback reaches only the original authorized continuation and is consumed once',async t=>{
  const f=await prepare(t);await f.observe(null);
  assert.equal(f.store.task(f.task.id).session,'owner-session');
  await f.service.tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].task,f.task.id);assert.equal(f.calls[1].referenceOnly,false);
  assert.match(f.calls[1].prompt,/"groupObservation"/);
  assert.match(f.calls[1].prompt,/已完成复核，证据为检查记录/);
  assert.match(f.calls[1].prompt,/"association":"inferred"/);
  const consumption=f.store.all('SELECT * FROM group_observation_consumptions');
  assert.equal(consumption.length,1);assert.equal(consumption[0].observation_job,f.admitted.job);
  await f.service.tick();assert.equal(f.calls.length,2);
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,1);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,1);
});

test('feedback changed while the continuation ran cannot be committed or delivered as a successful result',async t=>{
  const f=await prepare(t,{onContinuation:({messages})=>{
    messages.get('om_feedback').body.content=JSON.stringify({text:'反馈已被编辑'});
  }});
  await f.observe(null);await f.service.tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,0);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,0);
});

test('the next completed phase does not reuse feedback already consumed by the preceding phase',async t=>{
  let phases=0;
  const f=await prepare(t,{onContinuation:()=>{
    phases++;
    if(phases===1)return result('',{...checkpoint(),summary:'反馈已核验',completed:[
      {step:'核验',evidence:'结果已查证'},{step:'反馈',evidence:'群消息已核验'}]});
  }});
  await f.observe(null);await f.service.tick();await f.service.tick();
  assert.equal(f.calls.length,3);assert.match(f.calls[1].prompt,/"groupObservation"/);
  assert.doesNotMatch(f.calls[2].prompt,/"groupObservation"/);
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,1);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,1);
});

test('decision feedback holds the original continuation without preventing an unrelated task',async t=>{
  const f=await prepare(t);
  const other=f.service.receive(event('om_other','请处理另一个独立事项'));
  const decision={reason:'decision',result:'需本人决定',remaining:'等待明确决定',nextStep:'在原话题说明'};
  await f.observe(decision);
  assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','observation:hold:'+f.task.id));
  const next=f.store.nextJob();assert.ok(next);assert.equal(next.task,other.task);
  const held=f.store.one("SELECT state FROM jobs WHERE task=? AND json_extract(input,'$.continuationOf') IS NOT NULL",f.task.id);
  assert.equal(held.state,'pending');
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,0);
});

test('a changed task binding cannot transfer verified feedback to another task',async t=>{
  const f=await prepare(t);await f.observe(null);
  f.store.run('UPDATE tasks SET session=? WHERE id=?','different-session',f.task.id);
  await f.service.tick();
  assert.equal(f.calls.length,1,'executor must not run against the rebound task');
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,0);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,0);
});

test('additional evaluated feedback remains a durable original-topic notice when the last phase finishes',async t=>{
  const f=await prepare(t);await f.observe(null);
  const created=Date.now()+10,message='om_second_feedback';
  f.messages.set(message,raw(message,'补充了一条独立的复核意见',{sender:'ou_peer',created}));
  const second=await admitObservation({store:f.store,config,transport:f.transport,taskId:f.task.id,
    event:event(message,'补充了一条独立的复核意见',{sender:'ou_peer',mentioned:false,created,source:'platform-event'}),
    evidence:[f.source],classificationId:'second-classification'});
  f.store.run("UPDATE jobs SET state='running' WHERE id=?",second.job);
  await executeGroupObservation({store:f.store,config,transport:f.transport,
    job:f.store.one('SELECT * FROM jobs WHERE id=?',second.job),runner:async task=>({
      session:task.session,sourceSession:task.session,evaluationThread:'second-isolated-fork',
      completed:true,clientRequests:[],toolFree:true,text:JSON.stringify({reply:'',next:null,progress:null,
        collaborationResults:null,ownerReport:null})})});
  await f.service.tick();
  assert.equal(f.calls.length,2);assert.equal(f.store.task(f.task.id).state,'done');
  const consumed=f.store.all('SELECT * FROM group_observation_consumptions');
  assert.equal(consumed.length,1);assert.equal(consumed[0].observation_job,f.admitted.job);
  const pending=f.store.one('SELECT * FROM group_observation_reports WHERE job=?',second.job);
  assert.equal(pending.reason,'unapplied');assert.equal(pending.state,'pending');assert.equal(pending.root,f.root);
  assert.equal(pending.message,message);assert.equal(pending.owner,config.owner);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,1);
  await f.service.flushGroupObservationReports();await f.service.tick();await f.service.tick();
  const notice=f.store.one('SELECT * FROM group_observation_reports WHERE job=?',second.job);
  const out=f.store.one('SELECT * FROM outbox WHERE id=?',notice.outbox);
  assert.equal(out.state,'sent');assert.equal(out.root,f.root);assert.equal(out.owner_report,1);assert.match(out.body,/om_second_feedback/);
  assert.equal(f.sent.filter(row=>row.id===out.id).length,1);
  assert.equal(f.sent.filter(row=>row.body==='剩余步骤完成').length,1);
  assert.equal(f.calls.length,2,'the unapplied feedback must not create another execution phase');
});

test('feedback admitted during the final phase is assessed read-only after completion without another final notification',async t=>{
  let f,admitted,source,message;
  const created=Date.now();
  f=fixture(t,{onContinuation:async({task})=>{
    source='om_late_question';message='om_late_feedback';
    f.messages.set(source,raw(source,'请核对 '+subject,{sender:config.botId,type:'app',root:'om_late_request',created:created+1}));
    f.messages.set(message,raw(message,'复核结果为通过',{sender:'ou_peer',created:created+2}));
    admitted=await admitObservation({store:f.store,config,transport:f.transport,taskId:task.id,
      event:event(message,'复核结果为通过',{sender:'ou_peer',mentioned:false,created:created+2,source:'platform-event'}),
      evidence:[source],classificationId:'late-classification'});
    assert.equal(admitted.queued,true);
  }});
  const request=event('om_late_request','请处理 '+subject,{created});
  f.messages.set(request.id,raw(request.id,request.text,{created}));
  const received=f.service.receive(request);
  await f.service.tick();await f.service.tick();
  assert.equal(f.store.task(received.task).state,'done');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',admitted.job).state,'pending');
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,1);
  await f.service.tick();await f.service.tick();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',admitted.job).state,'done');
  assert.equal(f.calls.length,3);assert.equal(f.calls[2].kind,'group-observation');
  assert.equal(f.calls[2].referenceOnly,true);assert.equal(f.calls[2].task,received.task);
  assert.equal(f.store.task(received.task).state,'done');assert.equal(f.store.task(received.task).session,'owner-session');
  assert.equal(f.store.all('SELECT * FROM group_observation_consumptions').length,0);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE body='剩余步骤完成'").length,1);
  assert.equal(f.sent.filter(out=>out.body==='剩余步骤完成').length,1);
});
