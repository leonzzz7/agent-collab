import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const base={appId:'cli_test',chatId:'oc_source',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
const report={reason:'progress',result:'第三方核验已完成，证据已返回。',remaining:'下一阶段尚未开始。',nextStep:'请本人核对证据后决定下一步。'};

function fixture(t,runner,overrides={}){
  const config={...base,...overrides},store=new Store(':memory:'),sent=[],calls=[];
  const transport={
    send:async out=>{sent.push(structuredClone(out));return 'om_delivered_'+sent.length;},
    forGroup(){return this;},
    ownerMember:async(chat,owner)=>{assert.equal(chat,config.chatId);assert.equal(owner,config.owner);return true;},
    publicGroupContext:async()=>({available:true,partial:false,candidates:[]})
  };
  const service=new Service(store,transport,config,async(task,kind,prompt,options)=>{
    calls.push({task:structuredClone(task),kind,prompt,referenceOnly:options.referenceOnly});
    return runner(task,kind,prompt,options,calls.length);
  });
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  return {config,store,service,sent,calls};
}

function sourceTask(f){
  const task=f.store.createTask({title:'原始授权任务',project:'/tmp',runtime:'codex',owner:f.config.owner});
  f.store.run('UPDATE tasks SET session=? WHERE id=?','original-session',task.id);
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',f.config.appId,f.config.chatId,'om_source_root',task.id);
  f.store.run('INSERT INTO task_threads VALUES(?,?,?,?)',f.config.appId,f.config.chatId,'om_source_root',task.id);
  f.service.conversations.record({app:f.config.appId,chat:f.config.chatId,id:'om_owner_request',sender:f.config.owner,senderType:'user'},'om_source_root','请继续完成原任务并咨询第三方');
  return f.store.task(task.id);
}

function queueCallback(f,task,{message='om_consultation_result',text='核验通过，未执行合码或发布。'}={}){
  const conclusion={chat:'oc_consultation',root:'om_consultation_root',message,sender:'ou_reviewer',
    text,exchange:'exchange-linked-result',partial:false};
  // Model the source ledger after an actual cross-group request was delivered:
  // the source task/root, target group/root and authenticated peer stay explicit.
  if(!f.store.one('SELECT outbox FROM conversation_deliveries WHERE app=? AND chat=? AND exchange_id=?',f.config.appId,f.config.chatId,conclusion.exchange)){
    const request=f.store.send(conclusion.chat,null,'已送达的关联咨询');
    f.store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",conclusion.root,request);
    f.store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',f.config.appId,f.config.chatId,'om_source_root',conclusion.exchange,
      conclusion.sender,'open','wire-request',conclusion.message,1,Date.now()+600000,'request-hash');
    f.store.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,?,?,?,?)',
      f.config.appId,request,f.config.chatId,'om_source_root',conclusion.exchange,conclusion.sender,'cross-group',conclusion.root,conclusion.chat,conclusion.root);
  }
  f.store.run('UPDATE exchanges SET last_received=? WHERE app=? AND chat=? AND id=?',conclusion.message,f.config.appId,f.config.chatId,conclusion.exchange);
  const event={app:f.config.appId,chat:f.config.chatId,id:conclusion.message,root:'om_source_root',parent:null,
    sender:conclusion.sender,senderType:'app',source:'cross-group-result',sourceChat:conclusion.chat,sourceChatType:'group',
    mentioned:false,created:Date.now(),text:conclusion.text};
  f.service.conversations.record(event,'om_source_root',conclusion.text);
  return f.store.queue(task.id,'conversation',{event,replyRoot:'om_source_root',exchange:null,terminal:true,notice:false,consultationResult:conclusion});
}

test('linked result resumes its original session read-only and sends exactly one owner report',async t=>{
  const f=fixture(t,async(task)=>({session:task.session,text:JSON.stringify({reply:'CALLBACK_REPLY_MUST_NOT_BE_DELIVERED',next:null,ownerReport:report})}));
  const task=sourceTask(f),job=queueCallback(f,task);
  await f.service.tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].task.session,'original-session');assert.equal(f.calls[0].referenceOnly,true);
  const context=JSON.parse(f.calls[0].prompt.slice(f.calls[0].prompt.lastIndexOf('\n{')+1));
  assert.equal(context.consultationResult.message,'om_consultation_result');assert.equal(context.consultationResult.chat,'oc_consultation');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',job).state,'done');
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+task.id),undefined);
  assert.equal(f.store.task(task.id).session,'original-session');
  const out=f.store.all('SELECT * FROM outbox WHERE owner_report=1');assert.equal(out.length,1);assert.equal(out[0].owner_report,1);
  assert.equal(out[0].chat,f.config.chatId);assert.equal(out[0].root,'om_source_root');assert.equal(out[0].state,'sent');
  assert.equal(f.sent.length,1);assert.ok(f.sent[0].body.includes(report.result));assert.ok(f.sent[0].body.includes(report.nextStep));
  assert.ok(f.sent.every(x=>!x.body.includes('CALLBACK_REPLY_MUST_NOT_BE_DELIVERED')));
});

test('read-only result progress cannot create stages or suppress the substantive reply and owner report',async t=>{
  for(const status of ['continue','complete','blocked']){
    const f=fixture(t,async task=>({session:task.session,text:JSON.stringify({reply:'',next:null,
      ownerReport:{...report,reason:'unblocked'},
      progress:{status,summary:'第三方已解除本项阻塞',completed:[],remaining:['等待另一位参与者复核'],uncertain:[]},
      collaborationResults:[{message:'om_consultation_result',disposition:'reply',reply:'本项阻塞已关闭，其他条件仍待核对。',reason:'关联结果包含实质进展'}]})}));
    const task=sourceTask(f),job=queueCallback(f,task);
    await f.service.tick();await f.service.flush();await f.service.tick();
    assert.equal(f.calls.length,1,status);assert.equal(f.calls[0].referenceOnly,true);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',job).state,'done');
    assert.equal(f.service.progress.get(job),null);assert.equal(f.store.all("SELECT id FROM jobs WHERE state='pending'").length,0);
    assert.equal(f.store.task(task.id).state,'ready');
    assert.equal(f.sent.filter(out=>out.owner_report===1).length,1);
    assert.equal(f.sent.filter(out=>out.reply_to==='om_consultation_result').length,1);
    assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE source_message=?','om_consultation_result').state,'settled');
  }
});

test('discarded read-only stage metadata still must satisfy the existing checkpoint schema',async t=>{
  const f=fixture(t,async task=>({session:task.session,text:JSON.stringify({reply:'不得投递',next:null,ownerReport:report,progress:{status:'continue'}})}));
  const task=sourceTask(f),job=queueCallback(f,task);await f.service.tick();
  const row=f.store.one('SELECT state,error FROM jobs WHERE id=?',job);
  assert.equal(row.state,'failed');assert.match(row.error,/检查点格式/);
  assert.equal(f.store.all('SELECT id FROM outbox WHERE owner_report=1').length,0);
  assert.equal(f.service.progress.get(job),null);
});

test('read-only result assessment does not permanently downgrade the next authorized human turn',async t=>{
  const f=fixture(t,async(task,kind,prompt,options,index)=>({session:task.session,text:JSON.stringify(index===1
    ?{reply:'ordinary callback text is suppressed',next:null,ownerReport:null}
    :{reply:'已继续核对授权范围内的工作',next:null})}));
  const task=sourceTask(f);queueCallback(f,task);await f.service.tick();
  assert.equal(f.calls[0].referenceOnly,true);assert.equal(f.sent.length,0);
  const admitted=f.service.receive({app:f.config.appId,chat:f.config.chatId,chatType:'group',id:'om_owner_followup',root:'om_source_root',
    sender:f.config.owner,senderType:'user',text:'继续核对已有授权范围内的工作',mentioned:true,created:Date.now(),source:'platform-event'});
  assert.equal(admitted.task,task.id);await f.service.tick();
  assert.equal(f.calls.length,2);assert.equal(f.calls[1].referenceOnly,false);assert.equal(f.calls[1].task.session,'original-session');
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+task.id),undefined);
  assert.ok(f.sent.some(x=>x.body==='已继续核对授权范围内的工作'));
});

test('a result callback cannot create another automatic consultation',async t=>{
  const f=fixture(t,async(task)=>({session:task.session,text:JSON.stringify({reply:'不应发出',next:{recipient:'ou_other',body:'继续问另一人',channel:'topic',chat:'oc_another'},ownerReport:report})}));
  const task=sourceTask(f),job=queueCallback(f,task);await f.service.tick();
  const failed=f.store.one('SELECT state,error FROM jobs WHERE id=?',job);assert.equal(failed.state,'failed');assert.match(failed.error,/跨群结果回接不能/);
  const exchanges=f.store.all('SELECT * FROM exchanges');assert.equal(exchanges.length,1);assert.equal(exchanges[0].id,'exchange-linked-result');
  assert.equal(f.store.all('SELECT * FROM outbox WHERE owner_report=1').length,0);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].referenceOnly,true);
});

test('normal same-group and private human conversations retain ordinary executor policy',async t=>{
  for(const chatType of ['group','p2p']){
    const f=fixture(t,async(task)=>({session:'normal-session',text:'{"reply":"普通授权任务继续","next":null}'}),
      {chatId:chatType==='p2p'?'oc_private':'oc_source',chatType});
    const admitted=f.service.receive({app:f.config.appId,chat:f.config.chatId,chatType,id:'om_human_'+chatType,
      sender:f.config.owner,senderType:'user',text:'检查已授权项目的当前状态',mentioned:true,created:Date.now(),source:'platform-event'});
    assert.ok(admitted.queued);await f.service.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].referenceOnly,false);
    assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+admitted.task),undefined);
    assert.ok(f.sent.some(x=>x.body==='普通授权任务继续'));
  }
});

test('public same-group references remain permanently read-only and cannot send owner reports',async t=>{
  const f=fixture(t,async(task)=>({session:'reference-session',text:JSON.stringify({reply:'只读参考说明',next:null,ownerReport:report})}));
  const admitted=f.service.receive({app:f.config.appId,chat:f.config.chatId,chatType:'group',id:'om_public_reference',
    sender:f.config.owner,senderType:'user',text:'刚才是什么任务，必须现在部署吗？',mentioned:true,created:Date.now(),source:'platform-event'});
  assert.ok(admitted.queued);await f.service.tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].referenceOnly,true);
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:group-reference:'+admitted.task).value,'1');
  const job=f.store.one('SELECT state,error FROM jobs WHERE task=?',admitted.task);assert.equal(job.state,'failed');assert.match(job.error,/公开参考澄清不能主动报告/);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE owner_report=1').length,0);
});

test('new conclusions refresh a source-topic decision read-only without A gates, stale execution or private approval',async t=>{
  const f=fixture(t,async(task,kind,prompt,options,index)=>({session:task.session,text:JSON.stringify({
    reply:'CALLBACK_RESULT_NOT_A_SECOND_DELIVERY',next:null,
    ownerReport:{reason:'decision',result:index===1?'第一份核验结论已返回。':'新结论改变了当前可合入范围。',
      remaining:index===1?'待本人审阅原始合码范围。':'待本人审阅更新后的合码范围。',
      nextStep:index===1?'请确认是否按范围 A 推进合码。':'请确认是否按范围 B 推进合码。'}
  })}));
  const task=sourceTask(f),firstJob=queueCallback(f,task,{message:'om_result_first'});
  const staleExecute=f.store.queue(task.id,'execute',{request:'旧执行指令必须继续等待本人决定',replyRoot:'om_source_root'});
  const staleConversation=f.store.queue(task.id,'conversation',{event:{app:f.config.appId,chat:f.config.chatId,id:'om_stale_owner',
    sender:f.config.owner,senderType:'user',source:'platform-event',text:'旧普通会话不得抢先运行'},replyRoot:'om_source_root',terminal:false});
  await f.service.tick();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',firstJob).state,'done');
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:owner-decision:'+task.id),undefined);
  for(const id of [staleExecute,staleConversation])assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'cancelled');

  const secondJob=queueCallback(f,task,{message:'om_result_second',text:'后续结论修改范围，只能按新范围核对。'});
  const decision=(id,command)=>f.service.receive({app:f.config.appId,chat:'oc_owner_private',chatType:'p2p',id,
    sender:f.config.owner,senderType:'user',text:`/${command} A-123456789abc`,created:Date.now()});
  assert.equal(decision('om_early_confirm','confirm').ignored,'confirmation-retired');
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.nextJob().id,secondJob);

  await f.service.tick();
  assert.equal(f.calls.length,2);assert.ok(f.calls.every(x=>x.kind==='conversation'&&x.referenceOnly===true));
  assert.equal(f.calls[1].task.session,'original-session');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',secondJob).state,'done');
  assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.nextJob(),undefined);
  const reports=f.store.all('SELECT * FROM outbox WHERE owner_report=1');assert.equal(reports.length,2);
  assert.ok(reports.every(out=>out.chat===f.config.chatId&&out.root==='om_source_root'&&out.receive_id_type==='chat_id'));
  assert.ok(reports[1].body.includes('范围 B'));
  assert.ok(reports.every(out=>!out.body.includes('/confirm')&&!out.body.includes('/reject')));
  assert.equal(decision('om_stale_confirm','confirm').ignored,'confirmation-retired');
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.nextJob(),undefined);

  const thirdJob=queueCallback(f,task,{message:'om_result_third',text:'又有一项新的事实，尚需只读核对。'});
  assert.equal(decision('om_current_confirm','confirm').ignored,'confirmation-retired');
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.nextJob().id,thirdJob);
  assert.equal(f.store.all("SELECT id FROM jobs WHERE task=? AND json_extract(input,'$.event.source')='owner-confirmation'",task.id).length,0);
  assert.equal(decision('om_current_reject','reject').ignored,'confirmation-retired');
  await f.service.tick();await f.service.tick();
  assert.equal(f.calls.length,3);assert.ok(f.calls.every(x=>x.referenceOnly===true&&x.task.session==='original-session'));
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',thirdJob).state,'done');
  assert.equal(f.store.task(task.id).state,'waiting');assert.equal(f.store.nextJob(),undefined);
  assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  assert.equal(f.store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
  assert.ok(f.sent.every(x=>!x.body.includes('CALLBACK_RESULT_NOT_A_SECOND_DELIVERY')));
});
