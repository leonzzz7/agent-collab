import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const config={appId:'cli_handoff',chatId:'oc_source',chatType:'group',owner:'ou_owner',botId:'ou_baymax',
  runtime:'codex',project:'/tmp',model:'test-only',executionMode:'reviewed-autonomy'};
const target={chat:'oc_enabled_target',recipient:'ou_kyle',channel:'topic',body:'已获本人确认，请核对数据库新增字段的实际要求。'};
const event=(id='om_original',extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',id,
  sender:config.owner,senderType:'user',mentioned:true,source:'platform-event',created:Date.now()+1,
  text:'先准备草稿，等待我确认后再询问负责人。',...extra});
const progress=(status='continue',extra={})=>({status,summary:'当前阶段已核对',
  completed:[{step:'草稿已准备',evidence:'已保存当前方案，尚未对外发送'}],remaining:['核对剩余步骤并告知结果'],uncertain:[],...extra});
const report=reason=>({reason,result:'当前阶段成果已核验',remaining:'下一阶段尚未执行',nextStep:'在已有授权范围内推进下一步'});
const result=(task,body)=>({session:task.session||'native-handoff-session',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,...body})});

function fixture(t,runner){
  const store=new Store(':memory:'),sent=[],calls=[];
  const transport={
    async send(out){sent.push(structuredClone(out));return {messageId:'om_delivered_'+sent.length,
      chatId:out.receive_id_type==='open_id'?'oc_paired_private':out.chat};},
    async ownerMember(){return true;}
  };
  let service;
  service=new Service(store,transport,{...config},async(task,kind,prompt,options)=>{
    const job=store.one("SELECT * FROM jobs WHERE task=? AND state='running'",task.id);
    const call={task:structuredClone(task),job:structuredClone(job),input:JSON.parse(job.input),prompt,options};calls.push(call);
    options.onSession(task.session||'native-handoff-session');
    // A fake executor lifecycle exercises the persistence gate without spawning
    // an executor or using any external chat, model or project service.
    options.onExecutor?.({pid:process.pid,state:'running'});
    try{call.result=await runner({store,service,sent,calls},task,call);return call.result;}
    finally{options.onExecutor?.({pid:process.pid,state:'closed'});}
  });
  service.collaborationGroups=()=>[{chat:target.chat,name:'已启用协作群',bots:[{id:target.recipient,name:'Kyle'}]}];
  service.conversations.validateCrossGroup=(chat,peer)=>{
    if(chat!==target.chat||peer!==target.recipient)throw Error('目标群或机器人尚未核验');
  };
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  return {store,service,sent,calls};
}
async function tick(f){await f.service.tick();await f.service.reactions.flush();await f.service.flush();}
const pending=f=>f.store.all("SELECT * FROM jobs WHERE state='pending'");
const cross=f=>f.store.all("SELECT * FROM conversation_deliveries WHERE delivery='cross-group'");
const clarify=(f,root,id,text,extra={})=>f.service.receive(event(id,{root,text,created:Date.now()+10,...extra}));

test('an approved draft can hand off a continued stage to Kyle once while preserving its exact source task',async t=>{
  const f=fixture(t,async(f,task)=>f.calls.length===1
    ?result(task,{reply:'草稿已准备，请确认后再发给负责人。',progress:progress('blocked'),ownerReport:report('decision')})
    :result(task,{reply:'本人确认后的咨询已登记。',progress:progress(),next:target,ownerReport:report('progress')}));
  const assigned=f.service.receive(event());await tick(f);
  assert.equal(f.store.task(assigned.task).state,'waiting');assert.equal(cross(f).length,0);
  assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  const text='同意在已启用群向负责人核对数据库新增字段要求。';
  assert.equal(clarify(f,'om_original','om_owner_confirm',text).queued,true);
  assert.equal(clarify(f,'om_original','om_owner_confirm',text).duplicate,true);await tick(f);await tick(f);
  assert.equal(f.calls.length,2);assert.equal(f.store.task(assigned.task).state,'ready');assert.equal(pending(f).length,0);
  const call=f.calls[1],checkpoint=f.service.progress.get(call.job.id).checkpoint;
  assert.equal(call.input.event.sender,config.owner);assert.equal(call.input.event.ownerConfirmation,undefined);
  assert.ok(call.prompt.includes(text));assert.equal(call.task.id,assigned.task);
  assert.equal(checkpoint.status,'blocked');assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',call.job.id).state,'done');
  const links=cross(f);assert.equal(links.length,1);assert.equal(links[0].chat,config.chatId);
  assert.equal(links[0].root,'om_original');assert.equal(links[0].remote_chat,target.chat);assert.equal(links[0].peer,target.recipient);
  assert.equal(f.sent.filter(out=>out.chat===target.chat).length,1);
  assert.equal(f.store.all("SELECT * FROM owner_confirmations WHERE state='pending'").length,0);
  const out=f.store.one('SELECT * FROM outbox WHERE id=?',links[0].outbox);assert.equal(out.state,'sent');
  await f.service.finishConversation(call.job,f.store.task(assigned.task),call.input,call.result);await f.service.flush();
  assert.equal(cross(f).length,1);assert.equal(cross(f)[0].outbox,out.id);
  assert.equal(f.sent.filter(value=>value.chat===target.chat).length,1);assert.equal(pending(f).length,0);
});

test('a phased handoff only notifies the original owner after actual delivery, once per request',async t=>{
  for(const fail of [false,true]){
    const f=fixture(t,async(f,task)=>f.calls.length===1?result(task,{progress:progress()}):result(task,{progress:progress(),next:target}));
    const send=f.service.transport.send;
    f.service.transport.send=async out=>{
      if(out.chat===target.chat&&fail)throw Error('no delivery receipt');
      return send(out);
    };
    f.service.receive(event());await tick(f);await tick(f);await tick(f);
    const request=cross(f)[0],notices=f.sent.filter(x=>x.body.includes('协作请求已送达'));
    assert.equal(notices.length,fail?0:1);
    assert.equal(f.calls.length,2);assert.equal(cross(f).length,1);
    if(fail)assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',request.outbox).state,'failed');
    else{
      assert.ok(request.remote);assert.equal(notices[0].root,'om_original');assert.equal(notices[0].owner_report,1);
      assert.deepEqual(f.service.progress.get(f.calls[1].job.id).outputs,[request.outbox,notices[0].id]);
    }
  }
});

test('continued handoff still rejects an unverified cross-group destination before any request is registered',async t=>{
  const f=fixture(t,async(f,task)=>result(task,{progress:progress(),next:{...target,chat:'oc_unverified'},ownerReport:report('progress')}));
  const assigned=f.service.receive(event());await tick(f);
  assert.equal(f.store.task(assigned.task).state,'failed');assert.equal(cross(f).length,0);
  assert.equal(f.store.all('SELECT * FROM exchanges').length,0);
  assert.equal(f.sent.filter(out=>out.chat==='oc_unverified').length,0);
  assert.match(f.store.one('SELECT error FROM jobs WHERE task=?',assigned.task).error,/尚未核验/);
});

test('nonblocking progress reports do not turn phase continuation into another owner approval',async t=>{
  for(const reason of ['progress','unblocked']){
    const f=fixture(t,async(f,task)=>f.calls.length===1
      ?result(task,{reply:'阶段成果已保存',progress:progress(),ownerReport:report(reason)})
      :result(task,{reply:'剩余步骤完成并交付',progress:progress('complete',{summary:'全部已交付',remaining:[]})}));
    const assigned=f.service.receive(event('om_'+reason));await tick(f);
    assert.equal(f.store.task(assigned.task).state,'ready');assert.equal(pending(f).length,1);
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);assert.equal(cross(f).length,0);
    assert.equal(f.service.progress.get(f.calls[0].job.id).checkpoint.completed[0].step,'草稿已准备');
    await tick(f);await tick(f);
    assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);
    assert.equal(f.store.task(assigned.task).state,'done');assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.store.all('SELECT * FROM outbox WHERE body=?','剩余步骤完成并交付').length,1);
  }
});

test('decision and sensitive reports block continuation until the owner clarifies scope in the original topic',async t=>{
  for(const reason of ['decision','sensitive']){
    const f=fixture(t,async(f,task)=>f.calls.length===1
      ?result(task,{reply:'下一步仍待本人确认',progress:progress(),ownerReport:report(reason)})
      :result(task,{reply:'已处理本人确认的范围',progress:progress('complete',{summary:'确认范围已完成',remaining:[]})}));
    const assigned=f.service.receive(event('om_'+reason));await tick(f);
    const state=reason==='decision'?'waiting':'failed';
    assert.equal(f.store.task(assigned.task).state,state);assert.equal(pending(f).length,0);
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.service.progress.get(f.calls[0].job.id).checkpoint.status,'blocked');
    const notices=f.store.all('SELECT * FROM outbox WHERE owner_report=1');assert.equal(notices.length,1);
    assert.equal(notices[0].chat,config.chatId);assert.equal(notices[0].root,'om_'+reason);
    assert.doesNotMatch(notices[0].body,/\/confirm|\/reject|A-[a-f0-9-]{12}/);
    assert.equal(f.store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
    if(reason==='sensitive'){
      assert.ok(Number(f.store.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+assigned.task).value)>0);
      for(const senderType of ['user','app'])assert.equal(clarify(f,'om_'+reason,'om_third_'+senderType,'同意敏感操作，继续',{sender:'ou_other_'+senderType,senderType}).blocked,'failed');
    }
    assert.equal(f.service.receive(event('om_retired_'+reason,{chat:'oc_paired_private',chatType:'p2p',text:'/confirm A-123456789abc'})).ignored,'confirmation-retired');
    await tick(f);assert.equal(f.calls.length,1);assert.equal(f.store.task(assigned.task).state,state);
    assert.equal(clarify(f,'om_'+reason,'om_confirm_'+reason,'本人将范围改为只核验草稿，不执行权限变更').queued,true);await tick(f);
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].input.event.ownerConfirmation,undefined);
    assert.equal(f.calls[1].input.event.sender,config.owner);assert.equal(f.calls[1].input.replyRoot,'om_'+reason);
    assert.equal(f.store.task(assigned.task).owner,config.owner);assert.equal(f.store.task(assigned.task).state,'done');
  }
});

test('a continued handoff carrying a decision or sensitive report stays in its source topic and sends no unapproved request',async t=>{
  for(const reason of ['decision','sensitive']){
    const f=fixture(t,async(f,task)=>result(task,{reply:'该请求仍需本人确认',progress:progress(),next:target,ownerReport:report(reason)}));
    const assigned=f.service.receive(event('om_next_'+reason));await tick(f);await tick(f);
    assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
    assert.equal(f.store.task(assigned.task).state,reason==='decision'?'waiting':'failed');
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.service.progress.get(f.calls[0].job.id).checkpoint.status,'blocked');
    assert.equal(cross(f).length,0);assert.equal(f.store.all('SELECT * FROM exchanges').length,0);
    assert.equal(f.sent.filter(out=>out.chat===target.chat).length,0);
  }
});

test('a newer draft-only instruction supersedes a running turn before its planned handoff or report is queued',async t=>{
  const newInstruction='只重拟草稿，不发群；补充数据库新增字段。';
  const f=fixture(t,async(f,task,call)=>{
    if(call.input.event.id==='om_original'){
      call.options.onProgress({steps:[{label:'执行命令',status:'completed',exitCode:0}],stepCount:1});
      assert.equal(f.service.receive(event('om_draft_only',{root:'om_original',text:newInstruction})).queued,true);
      return result(task,{reply:'旧轮准备发送给 Kyle',progress:progress(),next:target,ownerReport:report('progress')});
    }
    assert.equal(call.input.event.id,'om_draft_only');assert.equal(call.options.recovery,true);
    assert.ok(call.prompt.includes(newInstruction));assert.ok(call.prompt.includes('不沿用已被替代的外发计划'));
    return result(task,{reply:'已按新指令修订草稿，尚未发送',progress:progress('complete',{summary:'草稿核验并修订完成',remaining:[]})});
  });
  const assigned=f.service.receive(event());await tick(f);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.calls[0].job.id).state,'cancelled');
  assert.equal(f.store.task(assigned.task).state,'ready');assert.equal(pending(f).length,1);
  assert.equal(cross(f).length,0);assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE owner_report=1').length,0);
  await tick(f);await tick(f);
  assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);assert.equal(cross(f).length,0);
  assert.equal(f.sent.filter(out=>out.chat===target.chat).length,0);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE body=?','已按新指令修订草稿，尚未发送').length,1);
});

test('an owner instruction arriving during asynchronous report preparation also prevents the old handoff',async t=>{
  const newInstruction='仅保存修订草稿，不向负责人或群聊发送。';
  const f=fixture(t,async(f,task,call)=>call.input.event.id==='om_original'
    ?result(task,{reply:'这份旧轮结果不得再发出',progress:progress(),next:target,ownerReport:report('progress')})
    :result(task,{reply:'新草稿已保存，等待你审阅',progress:progress('complete',{summary:'已核对并保存草稿',remaining:[]})}));
  let membershipChecks=0;
  f.service.ownerReports.ownerMember=async()=>{
    membershipChecks++;
    assert.equal(f.service.receive(event('om_draft_during_prepare',{root:'om_original',text:newInstruction})).queued,true);
    await Promise.resolve();return true;
  };
  const assigned=f.service.receive(event());await tick(f);
  assert.equal(membershipChecks,1);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.calls[0].job.id).state,'cancelled');
  assert.equal(f.store.task(assigned.task).state,'ready');assert.equal(pending(f).length,1);
  assert.equal(cross(f).length,0);assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE owner_report=1').length,0);
  await tick(f);await tick(f);
  assert.equal(f.calls.length,2);assert.equal(f.calls[1].options.recovery,true);
  assert.equal(f.calls[1].input.event.id,'om_draft_during_prepare');assert.ok(f.calls[1].prompt.includes(newInstruction));
  assert.equal(cross(f).length,0);assert.equal(f.sent.filter(out=>out.chat===target.chat).length,0);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE body=?','新草稿已保存，等待你审阅').length,1);
});

test('generic failure preserves a newer accepted owner instruction and reconciles it in the original context',async t=>{
  let originalEffects=0;
  const newInstruction='重新拟草稿，明确强调数据库需要新增字段；先核对已发生的操作。';
  const f=fixture(t,async(f,task,call)=>{
    if(call.input.event.id==='om_original'){
      originalEffects++;call.options.onProgress({steps:[{label:'执行命令',status:'completed',exitCode:0}],stepCount:1});
      assert.equal(f.service.receive(event('om_new_owner',{root:'om_original',text:newInstruction})).queued,true);
      throw Error('injected non-timeout protocol error');
    }
    assert.equal(call.input.event.id,'om_new_owner');assert.equal(task.owner,config.owner);assert.equal(task.session,'native-handoff-session');
    assert.ok(call.prompt.includes(newInstruction));
    if(call.options.recovery)return result(task,{progress:progress('continue',{
      summary:'已核对原阶段实际结果',completed:[{step:'已发生操作核验',evidence:'原阶段已经完成，不能重复'}],remaining:['按新指令修订草稿']})});
    return result(task,{reply:'修订草稿已补充数据库新增字段',progress:progress('complete',{summary:'新指令已交付',remaining:[]})});
  });
  const assigned=f.service.receive(event());await tick(f);
  const old=f.store.one("SELECT * FROM jobs WHERE task=? AND json_extract(input,'$.event.id')='om_original'",assigned.task);
  assert.equal(old.state,'failed');assert.equal(f.store.task(assigned.task).state,'ready');assert.equal(pending(f).length,1);
  assert.equal(JSON.parse(f.store.nextJob().input).event.id,'om_new_owner');
  await tick(f);assert.equal(f.calls[1].options.recovery,true);assert.equal(pending(f).length,1);
  await tick(f);await tick(f);
  assert.equal(originalEffects,1);assert.equal(f.calls.length,3);assert.equal(f.calls[2].options.recovery,false);
  assert.ok(f.calls.every(call=>call.task.id===assigned.task&&call.task.owner===config.owner));
  assert.equal(f.store.task(assigned.task).session,'native-handoff-session');assert.equal(f.store.task(assigned.task).state,'done');
  assert.equal(f.store.all('SELECT * FROM outbox WHERE body=?','修订草稿已补充数据库新增字段').length,1);
});

test('another human or bot pending during generic failure cannot revive the owner task',async t=>{
  for(const senderType of ['user','app']){
    const f=fixture(t,async(f,task,call)=>{
      const incoming=f.service.receive(event('om_other_'+senderType,{root:'om_original',sender:'ou_other',senderType,text:'继续原任务'}));
      assert.equal(incoming.queued,true);
      call.options.onProgress({steps:[{label:'执行命令',status:'completed'}],stepCount:1});
      throw Error('injected failure');
    });
    const assigned=f.service.receive(event());await tick(f);await tick(f);
    assert.equal(f.calls.length,1);assert.equal(f.store.task(assigned.task).state,'failed');assert.equal(f.store.nextJob(),undefined);
    assert.equal(f.service.receive(event('om_late_other_'+senderType,{root:'om_original',sender:'ou_other',senderType,text:'再次继续'})).blocked,'failed');
    await tick(f);assert.equal(f.calls.length,1);assert.equal(cross(f).length,0);
  }
});

test('terminal and ordinary bot notice rounds retain the existing no-ping-pong restriction',async t=>{
  for(const terminal of [false,true]){
    const f=fixture(t,async(f,task)=>result(task,{next:target}));
    const admitted=f.service.receive(event('om_guard_'+terminal,{sender:terminal?config.owner:'ou_other',senderType:terminal?'user':'app'}));
    if(terminal){
      const job=f.store.one('SELECT id,input FROM jobs WHERE task=?',admitted.task),input=JSON.parse(job.input);input.terminal=true;
      f.store.run('UPDATE jobs SET input=? WHERE id=?',JSON.stringify(input),job.id);
    }
    await tick(f);
    assert.equal(f.calls.length,1);assert.equal(cross(f).length,0);assert.equal(f.sent.filter(out=>out.chat===target.chat).length,0);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'failed');
    assert.equal(f.store.all("SELECT id FROM jobs WHERE state='pending'").length,0);
  }
});
