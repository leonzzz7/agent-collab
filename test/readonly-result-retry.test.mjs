import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const config={appId:'cli_retry',chatId:'oc_source',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:tmpdir()};
const deadline=extra=>Object.assign(Error('test readonly deadline'),{code:'AGENT_TIMEOUT',timeoutMs:900000,executorExited:true,...extra});
const answer=task=>({session:task.session,text:JSON.stringify({reply:'',next:null,progress:null,
  ownerReport:{reason:'progress',result:'结论已核对',remaining:'未执行合码',nextStep:'继续等待其他已发起的核验'},
  collaborationResults:[{message:'om_result',disposition:'reply',reply:'已核对这份结论，剩余条件继续保留',reason:'实质结果'}]})});

function fixture(t,runner,{path=':memory:',lifecycle=true}={}){
  const store=new Store(path),calls=[],sent=[],services=[];
  const transport={async send(out){sent.push({...out});return 'om_sent_'+sent.length;},forGroup(){return this;},async ownerMember(){return true;}};
  function create(){
    const service=new Service(store,transport,{...config},async(task,kind,prompt,options)=>{
      const job=store.one("SELECT * FROM jobs WHERE task=? AND state='running'",task.id);
      calls.push({task:{...task},job,prompt,options});
      if(lifecycle)options.onExecutor?.({pid:123456789,state:'running'});
      try{return await runner(task,options,calls.length,{store,service,job});}
      finally{if(lifecycle)options.onExecutor?.({pid:123456789,state:'closed'});}
    });
    services.push(service);return service;
  }
  const f={store,calls,sent,service:create(),restart:async()=>{
    f.service.disable();await f.service.reactions.stop();f.service=create();
  }};
  let closed=false;
  f.close=async()=>{if(closed)return;closed=true;for(const s of services){s.disable();await s.reactions.stop();}store.close();};
  t.after(()=>f.close());
  return f;
}
function callback(f){
  const s=f.store,task=s.createTask({title:'原任务',project:config.project,runtime:'codex',owner:config.owner});
  s.run('UPDATE tasks SET session=? WHERE id=?','original-session',task.id);
  s.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_root',task.id);
  s.run('INSERT INTO task_threads VALUES(?,?,?,?)',config.appId,config.chatId,'om_root',task.id);
  const out=s.send('oc_review',null,'已送达咨询');s.run("UPDATE outbox SET state='sent',remote='om_target_root' WHERE id=?",out);
  s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,'om_root','linked-result','ou_peer','open','wire','om_result',1,Date.now()+600000,'hash');
  s.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,?,?,?,?)',
    config.appId,out,config.chatId,'om_root','linked-result','ou_peer','cross-group','om_target_root','oc_review','om_target_root');
  const event={app:config.appId,chat:config.chatId,id:'om_result',root:'om_root',parent:null,sender:'ou_peer',senderType:'app',
    source:'cross-group-result',sourceChat:'oc_review',sourceChatType:'group',text:'核验结论',created:Date.now(),mentioned:false};
  const input={event,replyRoot:'om_root',exchange:null,terminal:true,notice:false,
    consultationResult:{chat:'oc_review',root:'om_target_root',message:event.id,sender:event.sender,text:event.text,exchange:'linked-result',partial:false}};
  f.service.conversations.record(event,'om_root',event.text);
  const id=s.queue(task.id,'conversation',input);return {task:s.task(task.id),id,input};
}
const pending=f=>f.store.all("SELECT * FROM jobs WHERE state='pending' ORDER BY rowid");
const owner=(f,task,id='om_new_owner')=>f.store.queue(task.id,'conversation',{event:{app:config.appId,chat:config.chatId,
  id,root:'om_root',sender:config.owner,senderType:'user',text:'按新指令核对，不重发原请求',mentioned:true,created:Date.now()},replyRoot:'om_root'});

test('verified readonly timeout retries once in the original session and delivers each result once',async t=>{
  const f=fixture(t,async(task,options,index)=>{assert.equal(options.referenceOnly,true);assert.equal(options.peerReview,false);
    assert.equal(options.recovery,false);if(index===1)throw deadline();return answer(task);});
  const {task,id}=callback(f);await f.service.tick();
  assert.equal(f.calls.length,1);assert.equal(pending(f).length,1);
  const retry=pending(f)[0];assert.equal(f.service.readonlyRetries.get(retry).attempt,1);
  assert.equal(f.service.progress.get(id),null);assert.equal(f.service.progress.get(retry.id),null);
  assert.equal(f.sent.filter(x=>x.body.includes('将自动重试 1 次')).length,1);
  await f.service.tick();await f.service.flush();await f.service.tick();
  assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);
  assert.ok(f.calls.every(x=>x.task.id===task.id&&x.task.session==='original-session'));
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',retry.id).state,'done');
  assert.equal(f.sent.filter(x=>x.owner_report===1).length,1);
  assert.equal(f.sent.filter(x=>x.reply_to==='om_result').length,1);
  assert.equal(f.store.one('SELECT state FROM collaboration_obligations WHERE source_message=?','om_result').state,'settled');
  assert.equal(f.store.all('SELECT * FROM exchanges').length,1);
  assert.ok(!f.calls[1].prompt.includes('readonly-result:'));
});

test('a second readonly timeout exhausts its durable budget and explains the bound',async t=>{
  const f=fixture(t,async()=>{throw deadline();});callback(f);
  await f.service.tick();await f.restart();await f.service.tick();await f.service.tick();
  assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);
  assert.equal(f.sent.filter(x=>x.body.includes('将自动重试 1 次')).length,1);
  assert.ok(f.sent.some(x=>x.body.includes('只读结果回接已自动重试 1 次，仍未完成')));
});

test('a final result completed during the interrupt grace is delivered without another model call',async t=>{
  const f=fixture(t,async task=>{throw deadline({completedResult:{...answer(task),completed:true}});});
  const {id}=callback(f);await f.service.tick();await f.service.flush();await f.service.tick();
  assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'done');
  assert.equal(f.sent.filter(x=>x.owner_report===1).length,1);
  assert.equal(f.sent.filter(x=>x.reply_to==='om_result').length,1);
});

test('executor exit must be reported and durably closed before a retry is queued',async t=>{
  for(const mode of ['missing-callback','still-running','unconfirmed-error']){
    const f=fixture(t,async(task,options)=>{
      if(mode==='still-running')options.onExecutor({pid:123456789,state:'running'});
      if(mode==='unconfirmed-error')options.onExecutor({pid:123456789,state:'closed'});
      throw deadline({executorExited:mode!=='unconfirmed-error'});
    },{lifecycle:false});
    callback(f);await f.service.tick();assert.equal(pending(f).length,0,mode);assert.equal(f.calls.length,1);
  }
});

test('new owner input during the first timeout takes priority without replaying the callback',async t=>{
  let first=true;const f=fixture(t,async(task,options,index,ctx)=>{
    if(first){first=false;owner(f,task);throw deadline();}
    assert.equal(options.referenceOnly,false);return {session:task.session,text:'{"reply":"新指令已处理","next":null}'};
  });const {id}=callback(f);await f.service.tick();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'cancelled');
  assert.equal(pending(f).length,1);assert.equal(f.service.readonlyRetries.get(pending(f)[0]),null);
  await f.service.tick();assert.equal(f.calls.length,2);assert.ok(f.sent.some(x=>x.body==='新指令已处理'));
  assert.ok(!f.sent.some(x=>x.body.includes('将自动重试')));
});

test('owner input accepted after queueing a retry cancels it before model invocation',async t=>{
  const f=fixture(t,async(task,options,index)=>{if(index===1)throw deadline();return {session:task.session,text:'{"reply":"本人新指令","next":null}'};});
  const {task}=callback(f);await f.service.tick();const retry=pending(f)[0];owner(f,task);
  await f.service.tick();assert.equal(f.calls.length,1);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',retry.id).state,'cancelled');
  await f.service.tick();assert.equal(f.calls.length,2);assert.equal(f.calls[1].options.referenceOnly,false);
});

test('owner input during a retry suppresses its stale outbound result',async t=>{
  const f=fixture(t,async(task,options,index)=>{if(index===1)throw deadline();owner(f,task);return answer(task);});
  callback(f);await f.service.tick();const retry=pending(f)[0];await f.service.tick();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',retry.id).state,'cancelled');
  assert.equal(f.sent.filter(x=>x.owner_report||x.reply_to==='om_result').length,0);
});

test('an already registered output prevents retry generation even before delivery succeeds',async t=>{
  for(const state of ['pending','uncertain','sent']){
    const f=fixture(t,async()=>{throw deadline();});const {task}=callback(f);await f.service.tick();
    const out=f.store.send(config.chatId,'om_root','已登记的结论');
    f.service.obligations.bindOutputs(task,['om_result'],[out]);f.store.run('UPDATE outbox SET state=? WHERE id=?',state,out);
    await f.service.tick();assert.equal(f.calls.length,1,state);
    assert.equal(f.sent.filter(x=>x.owner_report===1).length,0);
  }
});

test('session or registered source changes prevent a queued retry from using a different binding',async t=>{
  for(const change of ['session','source','mode']){
    const f=fixture(t,async()=>{throw deadline();});const {task}=callback(f);await f.service.tick();const retry=pending(f)[0];
    if(change==='session')f.store.run('UPDATE tasks SET session=? WHERE id=?','different-session',task.id);
    if(change==='source')f.store.run("UPDATE conversation_deliveries SET target_root='om_different'");
    if(change==='mode')f.store.run('INSERT INTO meta VALUES(?,?)','task:group-reference:'+task.id,'1');
    await f.service.tick();assert.equal(f.calls.length,1,change);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',retry.id).state,'cancelled');
  }
});

test('retry metadata survives a real store close and reopening without another attempt',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'readonly-result-retry-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const path=join(directory,'state.sqlite'),f=fixture(t,async()=>{throw deadline();},{path});
  callback(f);await f.service.tick();const next=pending(f)[0];
  await f.close();
  const restarted=fixture(t,async()=>{throw deadline();},{path});
  assert.equal(restarted.service.readonlyRetries.get(next).attempt,1);assert.equal(restarted.store.nextJob().id,next.id);
  await restarted.service.tick();await restarted.service.tick();
  assert.equal(f.calls.length+restarted.calls.length,2);assert.equal(pending(restarted).length,0);
});

test('a forged unregistered consultation result is not eligible for automatic retries',async t=>{
  const f=fixture(t,async()=>{throw deadline();});const {id}=callback(f);
  f.store.run("DELETE FROM conversation_deliveries");await f.service.tick();
  assert.equal(f.service.readonlyRetries.get({id}),null);assert.equal(pending(f).length,0);assert.equal(f.calls.length,1);
});

test('a retry still rejects a new consultation and never creates an execution phase',async t=>{
  const f=fixture(t,async(task,options,index)=>{if(index===1)throw deadline();return {session:task.session,
    text:JSON.stringify({reply:'不应外发',next:{recipient:'ou_another',body:'不应咨询'},ownerReport:null,progress:null})};});
  callback(f);await f.service.tick();const retry=pending(f)[0];await f.service.tick();
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',retry.id).state,'failed');
  assert.equal(f.store.all('SELECT * FROM exchanges').length,1);assert.equal(f.service.progress.get(retry.id),null);
});
