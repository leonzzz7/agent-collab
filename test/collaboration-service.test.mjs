import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {backfillRegistered,acceptCrossResult,crossCandidates} from '../lib/cross-group.mjs';
import {collaborationResults} from '../lib/collaboration-results.mjs';
import {Feishu,normalize} from '../lib/feishu.mjs';
import {subjectOf,peerPullRequest} from '../lib/task-subject.mjs';

const config={appId:'cli_collaboration',chatId:'oc_source',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
const owner=(id,extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',sender:config.owner,senderType:'user',id,mentioned:true,created:Date.now(),source:'platform-event',text:'请处理已授权任务',...extra});
const review=(id='om_review')=>owner(id,{root:'om_root',sender:'ou_charlee',senderType:'app',text:'核验完成，仍需修改PR中的验收说明。'});
const response=(task,body={})=>({session:task.session||'session-collaboration',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,collaborationResults:null,...body})});
const result=(message,disposition='reply')=>({message,disposition,reply:disposition==='no-action'?'':'已核对：需收窄验收措辞，未修改PR或发布。',reason:'结论包含需要处理的验收边界'});
const report={reason:'decision',result:'核验结论已收到；修改PR前等待本人处理。',remaining:'PR措辞尚待调整。',nextStep:'请在原话题明确PR修改范围；未合码或发布。'};
function fixture(t,runner){
 const store=new Store(':memory:'),sent=[],calls=[];
 const transport={async ownerMember(){return true;},async send(out){sent.push(structuredClone(out));return 'om_sent_'+sent.length;},
  forGroup(){return this;}};
 let service;service=new Service(store,transport,{...config},async(task,kind,prompt,options)=>{
  const context=JSON.parse(prompt.slice(prompt.lastIndexOf('\n{')+1));calls.push({context,options});
  return runner({store,service,sent,calls},task,context);
 });
 t.after(async()=>{service.disable();await service.reactions.stop();store.close();});return {store,service,sent,calls};
}
async function tick(f){await f.service.tick();await f.service.flush();}

test('owner supplement preserves third-party obligation and dispatches its reply and owner report once',async t=>{
 const f=fixture(t,async(f,task,ctx)=>{
  if(f.calls.length===1){
   assert.equal(f.calls[0].options.referenceOnly,true);
   assert.ok(f.service.receive(owner('om_images',{root:'om_root',text:'补图：展示截图',attachments:[]})).queued);
   return response(task,{collaborationResults:[result('om_review','owner-needed')],ownerReport:report});
  }
  assert.equal(ctx.pendingCollaborations.length,1);assert.equal(ctx.pendingCollaborations[0].message,'om_review');
  return response(task,{reply:'补图已核对。',collaborationResults:[result('om_review','owner-needed')],ownerReport:report});
 });
 const admitted=f.service.receive(review());await tick(f);
 assert.equal(f.store.one('SELECT state FROM jobs ORDER BY rowid LIMIT 1').state,'cancelled');
 assert.equal(f.sent.filter(out=>out.reply_to||out.owner_report).length,0);assert.equal(f.service.obligations.pending(f.store.task(admitted.task)).length,1);
 await tick(f);await tick(f);
 assert.equal(f.calls.length,2);assert.equal(f.sent.filter(out=>out.reply_to==='om_review').length,1);
 assert.equal(f.sent.filter(out=>out.owner_report===1).length,1);
 assert.ok(f.sent.every(out=>out.receive_id_type!=='open_id'));
 assert.equal(f.store.one('SELECT state FROM collaboration_obligations').state,'settled');
 assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
 assert.equal(f.service.receive(review()).duplicate,true);
 await tick(f);assert.equal(f.calls.length,2);
});

test('registered unmentioned participant results keep the exact source task and directed remote reply',async t=>{
 const f=fixture(t,async(f,task,ctx)=>{
  assert.equal(ctx.consultationResult.sender,'ou_charlee');assert.equal(f.calls[0].options.referenceOnly,true);
  assert.equal(ctx.pendingCollaborations[0].chat,'oc_target');
  return response(task,{collaborationResults:[result('om_remote_result','owner-needed')],ownerReport:report});
 });
 const task=f.store.createTask({title:'原任务',project:'/tmp',runtime:'codex',owner:config.owner});
 f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_root',task.id);
 f.service.conversations.record(owner('om_request'),'om_root','原始授权');
 f.store.run("UPDATE tasks SET session='existing-original-session' WHERE id=?",task.id);
 const group={store:f.store,service:f.service};
 const link=backfillRegistered(group,{sourceTask:task.id,sourceRoot:'om_root',targetChat:'oc_target',targetRoot:'om_target',remoteRequest:'om_target',peers:['ou_kyle','ou_charlee']});
 const event={...review('om_remote_result'),chat:'oc_target',root:'om_target',parent:'om_target',mentioned:false};
 assert.equal(acceptCrossResult(group,{...link,task:task.id},event,{text:event.text,partial:false}).task,task.id);
 await tick(f);await tick(f);
 assert.equal(f.store.task(task.id).session,'existing-original-session');assert.equal(f.calls.length,1);
 const answer=f.sent.find(out=>out.reply_to==='om_remote_result');assert.equal(answer.chat,'oc_target');assert.equal(answer.reply_peer,'ou_charlee');
 const ownerOut=f.sent.find(out=>out.owner_report===1);assert.equal(ownerOut.chat,config.chatId);assert.equal(ownerOut.root,'om_root');
 assert.equal(acceptCrossResult(group,{...link,task:task.id},event,{text:event.text,partial:false}).duplicate,true);
});

const stage={status:'continue',summary:'已核实 A',completed:[{step:'A',evidence:'已保存 A'}],remaining:['仅完成 B'],uncertain:[]};
function incoming(f,task){
 const group={store:f.store,service:f.service};
 const link=backfillRegistered(group,{sourceTask:task.id,sourceRoot:'om_root',targetChat:'oc_target',targetRoot:'om_target',remoteRequest:'om_target',peers:['ou_charlee']});
 const e={...review('om_response'),chat:'oc_target',root:'om_target',parent:'om_target',mentioned:false};
 const receive=()=>acceptCrossResult(group,{...link,task:task.id},e,{text:e.text,partial:false});
 assert.equal(receive().queued,true);assert.equal(receive().duplicate,true);
}

test('a callback during an authorized stage runs read-only before the remaining work and a single owner notification',async t=>{
 for(const reason of ['progress','decision','sensitive']){
  const f=fixture(t,async(f,task,ctx)=>{
   if(f.calls.length===1){incoming(f,task);return response(task,{progress:stage});}
   if(ctx.consultationResult)return response(task,{ownerReport:{...report,reason},
    collaborationResults:[result('om_response',reason==='progress'?'reply':'owner-needed')]});
   return response(task,{reply:'B 已交付',progress:{...stage,status:'complete',remaining:[]}});
  });
  const {task}=f.service.receive(owner('om_root'));
  await tick(f);await tick(f);await tick(f);await tick(f);
  assert.equal(f.calls[1].options.referenceOnly,true);
  assert.equal(f.sent.filter(x=>x.reply_to==='om_response').length,1);
  if(reason==='sensitive'){
   assert.equal(f.calls.length,2);assert.equal(f.store.task(task).state,'failed');continue;
  }
  assert.equal(f.calls.length,3);assert.equal(f.calls[2].options.referenceOnly,false);
  assert.equal(f.calls[2].context.event.id,'om_root');assert.equal(f.calls[2].context.executionProgress.phase,2);
  assert.deepEqual(f.calls[2].context.executionProgress.checkpoint,stage);
  assert.deepEqual(f.calls[2].context.pendingCollaborations,[]);
  assert.equal(f.store.task(task).state,'done');
  const notices=f.sent.filter(x=>x.body==='B 已交付');assert.equal(notices.length,1);
  assert.equal(notices[0].owner_report,1);assert.equal(notices[0].root,'om_root');
 }
});

test('a late result keeps its own read-only assessment instead of changing an already queued owner phase',async t=>{
 const f=fixture(t,async(f,task,ctx)=>{
  if(f.calls.length===1)return response(task,{progress:stage});
  if(ctx.consultationResult)return response(task,{ownerReport:report,collaborationResults:[result('om_response','owner-needed')]});
  return response(task,{reply:'B 已交付',progress:{...stage,status:'complete',remaining:[]}});
 });
 const {task}=f.service.receive(owner('om_root'));await tick(f);
 incoming(f,f.store.task(task));await tick(f);await tick(f);
 assert.equal(f.calls.length,3);assert.deepEqual(f.calls[1].context.pendingCollaborations,[]);
 assert.ok(!f.calls[1].context.history.some(x=>x.id==='om_response'));
 assert.equal(f.calls[2].options.referenceOnly,true);assert.equal(f.calls[2].context.pendingCollaborations[0].message,'om_response');
 assert.equal(f.sent.filter(x=>x.body==='B 已交付').length,1);
 assert.equal(f.sent.filter(x=>x.reply_to==='om_response').length,1);
});

test('a callback timeout retries before continuation and a failed retry does not strand the owner phase',async t=>{
 const f=fixture(t,async(f,task,ctx)=>{
  if(f.calls.length===1){incoming(f,task);return response(task,{progress:stage});}
  if(ctx.consultationResult){
   f.calls.at(-1).options.onExecutor({pid:12345678,state:'closed'});
   throw Object.assign(Error('timeout'),{code:'AGENT_TIMEOUT',executorExited:true});
  }
  return response(task,{reply:'剩余工作完成',progress:{...stage,status:'complete',remaining:[]},collaborationResults:[result('om_response')]});
 });
 const {task}=f.service.receive(owner('om_root'));
 for(let i=0;i<5;i++)await tick(f);
 assert.deepEqual(f.calls.map(call=>call.options.referenceOnly),[false,true,true,false]);
 assert.equal(f.calls[3].context.pendingCollaborations[0].message,'om_response');
 assert.equal(f.store.task(task).state,'done');
 assert.equal(f.sent.filter(out=>out.reply_to==='om_response').length,1);
 assert.equal(f.sent.filter(out=>out.body==='剩余工作完成').length,1);
});

test('restarting inside a callback preserves the owner phase only with verified exit and source',async t=>{
 for(const mode of ['closed','live','source-changed']){
  const f=fixture(t,async(f,task,ctx)=>{
   if(f.calls.length===1){incoming(f,task);return response(task,{progress:stage});}
   if(ctx.consultationResult)return response(task,{collaborationResults:[result('om_response')]});
   return response(task,{reply:'B 已交付',progress:{...stage,status:'complete',remaining:[]}});
  });
  const {task}=f.service.receive(owner('om_root'));await tick(f);
  const job=f.store.claimJob(),input=JSON.parse(job.input);
  assert.equal(f.service.readonlyRetries.start(job,f.store.task(task),input),true);
  f.service.readonlyRetries.executor(job,{pid:process.pid,state:mode==='live'?'running':'closed'});
  if(mode==='source-changed')f.store.run("UPDATE conversation_deliveries SET target_root='om_wrong'");
  assert.equal(f.store.recover(),1);
  await tick(f);await tick(f);await tick(f);
  if(mode==='closed'){
   assert.deepEqual(f.calls.map(x=>x.options.referenceOnly),[false,true,false]);
   assert.equal(f.store.task(task).state,'done');assert.equal(f.sent.filter(x=>x.body==='B 已交付').length,1);
  }else{assert.equal(f.calls.length,1);assert.equal(f.store.task(task).state,'uncertain');}
 }
});

test('failed delivery retains the same outputs without re-evaluating or repeating the collaboration',async t=>{
 const f=fixture(t,async(f,task)=>response(task,{collaborationResults:[result('om_review')]}));
 let attempts=0;f.service.transport.send=async()=>{attempts++;throw Error('network unavailable');};
 const admitted=f.service.receive(review());await tick(f);await f.service.flush();
 const obligation=f.store.one('SELECT * FROM collaboration_obligations'),ids=JSON.parse(obligation.outputs);
 assert.equal(obligation.state,'pendingDelivery');assert.equal(ids.length,1);assert.equal(f.service.obligations.pending(f.store.task(admitted.task)).length,0);
 assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',ids[0]).state,'failed');
 await tick(f);assert.equal(f.calls.length,1);assert.equal(attempts,2);
});

test('ordinary bot notices may describe progress without gaining an execution stage',async t=>{
 for(const status of ['continue','complete','blocked']){
  const f=fixture(t,async(f,task)=>response(task,{collaborationResults:[result('om_review')],
   progress:{status,summary:'本轮只读评估完成',completed:[],remaining:['另一个事项仍待核对'],uncertain:[]}}));
  const received=f.service.receive(review());await tick(f);await tick(f);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.referenceOnly,true);
  const job=f.store.one('SELECT id,state FROM jobs WHERE task=?',received.task);
  assert.equal(job.state,'done');assert.equal(f.service.progress.get(job.id),null);
  assert.equal(f.sent.filter(out=>out.reply_to==='om_review').length,1);
  assert.equal(f.store.all('SELECT id FROM exchanges').length,0);
 }
});

test('pause, cancellation and owner changes gate already prepared collaboration delivery',async t=>{
 for(const boundary of ['paused','cancelled','owner-changed']){
  const f=fixture(t,async(f,task)=>response(task,{collaborationResults:[result('om_review')]}));
  f.service.flushing=true;
  const admitted=f.service.receive(review());await f.service.tick();f.service.flushing=false;
  const out=f.store.one('SELECT * FROM outbox WHERE reply_to=?','om_review');assert.ok(out);
  if(boundary==='owner-changed')f.store.run('UPDATE tasks SET owner=? WHERE id=?','ou_other_owner',admitted.task);
  else f.store.run('UPDATE tasks SET state=? WHERE id=?',boundary,admitted.task);
  await f.service.flush();assert.equal(f.sent.length,0,boundary);
  assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,boundary==='paused'?'pending':'cancelled');
  assert.equal(f.calls.length,1);
 }
});

test('ordinary multi-recipient request emits one registered message and no protocol envelope',async t=>{
 const f=fixture(t,async(f,task)=>response(task,{next:{recipient:'ou_kyle',recipients:['ou_kyle','ou_charlee'],channel:'topic',chat:'oc_target',body:'请核验已有授权范围内的方案。<at user_id="all">所有人</at><at user_id="ou_unregistered">额外对象</at>'}}));
 const verify=(chat,peers)=>{assert.equal(chat,'oc_target');assert.deepEqual(peers,['ou_kyle','ou_charlee']);};
 f.service.validateRegistered=async(...args)=>verify(...args);f.service.conversations.validateRegistered=verify;
 f.service.receive(owner('om_owner_request'));await tick(f);
 const requests=f.sent.filter(out=>out.chat==='oc_target');assert.equal(requests.length,1);assert.ok(!requests[0].body.includes('[agent-collab:v1]'));
 assert.ok(!requests[0].body.includes('user_id="all"'));assert.ok(!requests[0].body.includes('ou_unregistered'));
 assert.equal(f.store.all("SELECT * FROM conversation_deliveries WHERE delivery='registered'").length,1);
 assert.equal(f.store.all('SELECT * FROM conversation_participants').length,2);
});

test('registered card routes verified mentions and replies to the original task exactly once',async t=>{
 const url='https://github.com/example/project/pull/78',peers=['ou_kyle','ou_gavin','ou_charlee'];
 const f=fixture(t,async(f,task)=>response(task,{next:{recipient:peers[0],recipients:peers,channel:'topic',chat:'oc_target',body:`请独立 Review [PR #78](${url})，回复具体结论。`}}));
 f.service.validateRegistered=async()=>{};f.service.conversations.validateRegistered=()=>{};
 const calls=[],adapter=Object.create(Feishu.prototype);
 adapter.config={...config};adapter.client={im:{message:{create:async request=>{calls.push(request);return {code:0,data:{message_id:'om_card'}};}}}};
 f.service.transport=adapter;
 const started=f.service.receive(owner('om_original'));await tick(f);
 assert.equal(calls.length,1);const payload=calls[0].data;
 assert.equal(payload.msg_type,'interactive');
 const delivered=f.store.one("SELECT * FROM conversation_deliveries WHERE delivery='registered'");
 assert.equal(delivered.remote,'om_card');assert.equal(delivered.target_root,'om_card');assert.equal(payload.uuid,delivered.outbox);
 const card=JSON.parse(payload.content),markdown=card.body.elements[0].content;
 for(const peer of peers)assert.ok(markdown.includes(`<at id=${peer}></at>`));
 const group={store:f.store,service:f.service};
 for(const [i,peer] of peers.entries()){
  const receiverId='ou_receiver_'+i,receiverConfig={...config,appId:'cli_receiver_'+i,chatId:'oc_target',botId:receiverId,owner:'ou_receiver_owner'};
  const incoming=normalize(receiverConfig.appId,{sender:{sender_type:'bot',sender_id:{open_id:'ou_baymax'}},message:{message_id:'om_card',chat_id:'oc_target',chat_type:'group',message_type:'interactive',content:payload.content,mentions:[{key:'@_user_1',id:{open_id:receiverId},name:'Agent'}]}},receiverId);
  assert.equal(incoming.mentioned,true);assert.equal(subjectOf(incoming.text).subject,url);assert.equal(peerPullRequest(incoming.text).link,url);
  const receiverStore=new Store(':memory:'),responses=[];
  const receiver=new Service(receiverStore,{send:async out=>{responses.push(out);return 'om_answer_'+i;}},receiverConfig,
    async task=>({session:'review-session',text:JSON.stringify({reply:'PR #78 已核验，发现一项待处理问题。',next:null})}));
  try{
   const accepted=receiver.receive(incoming);assert.equal(accepted.queued,true);
   await receiver.tick();await receiver.flush();assert.equal(responses.length,1);
   const result={app:config.appId,chat:'oc_target',chatType:'group',id:'om_answer_'+i,root:'om_card',parent:'om_card',sender:peer,senderType:'app',mentioned:false,source:'platform-event',created:Date.now(),text:responses[0].body};
   const links=crossCandidates(group,result);assert.equal(links.length,1);
   assert.equal(acceptCrossResult(group,links[0],result,{text:result.text,partial:false}).task,started.task);
   assert.equal(acceptCrossResult(group,links[0],result,{text:result.text,partial:false}).duplicate,true);
  }finally{receiver.disable();await receiver.reactions.stop();receiverStore.close();}
 }
 assert.equal(f.store.one("SELECT COUNT(*) n FROM jobs WHERE json_extract(input,'$.consultationResult.message') IS NOT NULL").n,3);
 await f.service.flush();assert.equal(calls.length,1);
});

test('registered delivery retries keep identical card payload and preserve earlier legacy attempts',async t=>{
 for(const legacy of [false,true]){
  const f=fixture(t,async(f,task)=>response(task,{next:{recipient:'ou_peer',recipients:['ou_peer'],channel:'topic',chat:'oc_target',body:'请看 **说明** [链接](https://example.com)'}}));
  f.service.validateRegistered=async()=>{};f.service.conversations.validateRegistered=()=>{};
  const calls=[],adapter=Object.create(Feishu.prototype);adapter.config={...config};
  adapter.client={im:{message:{create:async request=>{calls.push(request.data);if(!legacy&&calls.length===1){
   adapter.prepare=function(out){const next=Feishu.prototype.prepare.call(this,out);next.data.content='renderer changed after restart';return next;};
   throw Error('timeout');
  }return {code:0,data:{message_id:'om_card'}};}}}};
  f.service.transport=adapter;f.service.flushing=true;f.service.receive(owner('om_original'));await f.service.tick();f.service.flushing=false;
  f.store.run("UPDATE outbox SET state='sent' WHERE chat=?",config.chatId);
  if(legacy)f.store.run("UPDATE outbox SET attempts=1 WHERE chat='oc_target'");
  await f.service.flush();if(!legacy)await f.service.flush();
  if(legacy){assert.equal(calls.length,1);assert.equal(calls[0].msg_type,'text');assert.match(JSON.parse(calls[0].content).text,/\*\*说明\*\*/);}
  else {assert.equal(calls.length,2);assert.equal(calls[0].msg_type,'interactive');assert.deepEqual(calls[1],calls[0]);}
 }
});

test('resolution cannot target another message, skip its source, or replace an owner decision with silence',()=>{
 const pending=[{message:'om_known',chat:'oc_source',root:'om_root',sender:'ou_charlee',text:'request'}];
 assert.throws(()=>collaborationResults([result('om_other')],pending),/可信来源/);
 assert.throws(()=>collaborationResults(null,pending,{expected:['om_known']}),/尚未处置/);
 assert.throws(()=>collaborationResults([result('om_known','owner-needed')],pending),/原话题回报/);
 assert.throws(()=>collaborationResults([result('om_known'),result('om_known')],pending),/重复处置/);
 assert.equal(collaborationResults([{...result('om_known','no-action'),reason:'与已答复结论完全重复，无新增事项'}],pending).length,1);
});
