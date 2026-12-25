import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {acceptCrossResult,crossCandidates} from '../lib/cross-group.mjs';

const config={appId:'cli_isolation',chatId:'oc_source',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:tmpdir()};
const urlA='https://github.com/example/project/pull/17',urlB='https://github.com/example/project/pull/18';

function fixture(t,{path=':memory:'}={}){
  const store=new Store(path),sent=[],calls=[];
  const transport={async send(out){sent.push({...out});return 'om_delivered_'+sent.length;},forGroup(){return this;},async ownerMember(){return true;}};
  const service=new Service(store,transport,{...config},async(task,kind,prompt,options)=>{
    const context=JSON.parse(prompt.slice(prompt.lastIndexOf('\n{')+1));
    calls.push({task:{...task},options,context});
    return {session:task.session,text:JSON.stringify({reply:'已核对当前任务',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  let closed=false;const close=async()=>{if(closed)return;closed=true;service.disable();await service.reactions.stop();store.close();};
  t.after(close);return {store,service,sent,calls,close};
}
function task(f,name,url){
  const value=f.store.createTask({title:'阅读 '+url,project:config.project,runtime:'codex',owner:config.owner});
  const root='om_'+name;
  f.store.run('UPDATE tasks SET session=? WHERE id=?','session_'+name,value.id);
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,value.id);
  f.store.run('INSERT INTO task_threads VALUES(?,?,?,?)',config.appId,config.chatId,root,value.id);
  f.service.conversations.record({app:config.appId,chat:config.chatId,id:root,sender:config.owner,senderType:'user'},root,'阅读这个PR的改动 '+url+'，请先提供草稿');
  return {...f.store.task(value.id),root};
}
const event=(root,id,text,extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',id,root,parent:root,
  sender:config.owner,senderType:'user',text,mentioned:true,created:Date.now()+1,source:'platform-event',...extra});
function request(f,source){
  const exchange='exchange_'+source.id,remote='om_remote_'+source.id.slice(2),out=f.store.send('oc_target',null,'请review '+urlA);
  f.store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",remote,out);
  f.store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,source.root,exchange,'ou_peer','open','wire-request',null,1,Date.now()+600000,'hash');
  f.store.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,'registered',?,?,?)",
    config.appId,out,config.chatId,source.root,exchange,'ou_peer',remote,'oc_target',remote);
  f.store.run('INSERT INTO conversation_participants VALUES(?,?)',out,'ou_peer');
  const incoming={app:config.appId,chat:'oc_target',chatType:'group',id:'om_result_'+source.id.slice(2),root:remote,parent:remote,
    sender:'ou_peer',senderType:'app',created:Date.now(),text:'',mentioned:true};
  const group={store:f.store,service:f.service},link=crossCandidates(group,incoming)[0];
  assert.equal(link.task,source.id);return {group,link,incoming};
}

test('a registered response for the wrong object is quarantined once before model input or permission changes',async t=>{
  const f=fixture(t),a=task(f,'a',urlA);task(f,'b',urlB);const {group,link,incoming}=request(f,a);
  const conclusion={text:'@Baymax\nPR18 独立审阅完成，建议修改注册入口。',partial:false};
  assert.equal(acceptCrossResult(group,link,incoming,conclusion).quarantined,true);
  assert.equal(acceptCrossResult(group,link,incoming,conclusion).duplicate,true);
  await f.service.tick();
  assert.equal(f.calls.length,0);assert.equal(f.store.all('SELECT id FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM task_result_quarantine').length,1);
  assert.equal(f.store.all('SELECT * FROM outbox WHERE root=?',a.root).length,1);
  assert.equal(f.store.all('SELECT * FROM conversation_messages WHERE id=?',incoming.id).length,0);
  assert.equal(f.store.all('SELECT * FROM collaboration_obligations').length,0);
  assert.equal(f.store.task(a.id).state,'ready');assert.equal(f.store.task(a.id).session,'session_a');
  assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
});

test('an explicit owner instruction returns to the existing task and original session without contaminating the source',async t=>{
  const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
  const e=event(a.root,'om_switch','pr18也是一样，你结合意见修改并提交到对应分支');
  const result=f.service.receive(e);assert.equal(result.handoff,true);assert.equal(result.task,b.id);
  assert.equal(f.service.receive(e).duplicate,true);
  assert.equal(f.store.all('SELECT id FROM jobs WHERE task=?',a.id).length,0);
  assert.equal(f.store.all('SELECT id FROM jobs WHERE task=?',b.id).length,1);
  assert.equal(f.store.all('SELECT id FROM conversation_messages WHERE root=? AND body=?',a.root,e.text).length,0);
  await f.service.tick();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].task.id,b.id);assert.equal(f.calls[0].task.session,'session_b');
  assert.equal(f.calls[0].context.taskContext.subject,urlB);
  assert.equal(f.calls[0].context.taskContext.handoff.fromTask,a.id);
  assert.equal(f.calls[0].context.taskContext.handoff.message,e.id);
  assert.ok(f.calls[0].context.history.some(row=>row.body===e.text));
  assert.ok(!f.calls[0].context.history.some(row=>row.body.includes(urlA)));
  const ownInput=f.store.one('SELECT input FROM jobs WHERE task=?',b.id);
  assert.equal(JSON.parse(ownInput.input).event.senderType,'local');
});

test('a new subject gets a fresh topic, owner phase and verified audience exactly once',async t=>{
  const f=fixture(t),a=task(f,'source',urlA);
  const {link}=request(f,a);
  f.store.run("INSERT INTO conversation_participants VALUES(?,?)",link.outbox,'ou_second');
  const e=event(a.root,'om_derive','顺带让他们review下pr18吧');
  const first=f.service.receive(e);
  assert.ok(first.derived);assert.notEqual(first.task,a.id);
  assert.equal(f.service.receive(e).duplicate,true);
  assert.equal(f.service.receive({...e,id:'om_duplicate'}).blocked,'pending-topic');
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM local_topics').length,1);
  const calls=[];
  f.service.validateRegistered=async(chat,ids)=>calls.push([chat,ids]);
  f.service.conversations.validateRegistered=()=>true;
  const runner=f.service.conversationRunner;
  f.service.conversationRunner=async(...args)=>{
    const result=await runner(...args);
    assert.ok(args[2].includes('derivedFrom 仅说明'));
    result.text=JSON.stringify({reply:'',next:{recipient:'ou_peer',recipients:['ou_second','ou_peer'],body:'请核对 '+urlB,chat:'oc_target',channel:'topic'}});
    return result;
  };
  await f.service.tick();await f.service.tick();
  assert.equal(f.calls.length,1);
  const [{task:child,context}]=f.calls;
  assert.equal(child.id,first.task);assert.equal(child.session,null);
  assert.equal(context.taskContext.subject,urlB);
  assert.deepEqual(context.taskContext.derivedFrom,{fromTask:a.id,message:e.id,chat:'oc_target',recipients:['ou_peer','ou_second']});
  assert.ok(context.executionProgress);assert.equal(context.taskContext.handoff,null);
  assert.ok(!JSON.stringify(context).includes(urlA));assert.deepEqual(context.pendingCollaborations,[]);
  assert.equal(f.store.task(a.id).session,'session_source');
  assert.equal(f.store.all('SELECT * FROM jobs WHERE task=?',a.id).length,0);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE task=?',child.id).state,'done');
  assert.equal(calls.length,2);
  const sent=f.sent.filter(o=>o.chat==='oc_target');assert.equal(sent.length,1);
  assert.equal(sent[0].root,null);assert.match(sent[0].body,/pull\/18/);
  const row=f.store.one("SELECT * FROM conversation_deliveries WHERE outbox=?",sent[0].id);
  assert.notEqual(row.root,a.root);assert.notEqual(row.target_root,link.target_root);
  assert.equal(f.service.receive(e).duplicate,true);
  assert.equal(f.store.all('SELECT * FROM jobs').length,1);
});

test('document and arbitrary owner assignments use independent subjects and no implicit audience',async t=>{
  const doc='https://tenant.feishu.cn/wiki/DocRef';
  for(const text of ['另外帮我审阅 '+doc,'另开一个任务：整理昨日的服务超时情况']){
    const f=fixture(t),a=task(f,'src',urlA);request(f,a);
    const r=f.service.receive(event(a.root,'om_separate',text));assert.ok(r.derived);
    await f.service.tick();
    const [{context}]=f.calls;
    assert.equal(context.taskContext.subject,text.includes(doc)?doc:'task:'+r.task);
    assert.deepEqual(context.taskContext.derivedFrom,{fromTask:a.id,message:'om_separate'});
    assert.equal(context.history.some(item=>item.body.includes(urlA)),false);
  }
});

test('no guessed audience, participant changes, ambiguous objects or untrusted assignments start a child',async t=>{
  for(const mode of ['missing','multiple','unverified','two','peer','bot','broken']){
    const f=fixture(t),a=task(f,'parent',urlA);
    const e=event(a.root,'om_guard','顺带让他们review下pr18吧');
    if(mode==='two')e.text+='和 PR19';
    if(mode==='peer'||mode==='bot'){e.sender='ou_else';e.senderType=mode==='bot'?'app':'user';}
    if(mode==='broken')e.contentPartial=true;
    if(mode!=='missing')request(f,a);
    if(mode==='multiple'){
      const other=task(f,'other',urlA),{link}=request(f,other);
      f.store.run('UPDATE conversation_deliveries SET root=? WHERE outbox=?',a.root,link.outbox);
      f.store.run("INSERT INTO conversation_participants VALUES(?,?)",link.outbox,'ou_other');
    }
    const result=f.service.receive(e);
    if(mode==='unverified'){
      assert.ok(result.derived);
      f.service.validateRegistered=async()=>{throw Error('outside group');};await f.service.tick();
      assert.equal(f.calls.length,0);assert.ok(!f.sent.some(o=>o.chat==='oc_target'));
    }else{
      assert.ok(!result?.derived,mode);
      assert.equal(f.store.all('SELECT * FROM local_topics').length,0);
    }
  }
});

test('a pending independent incident investigation survives restart without repeating the source instruction',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-derive-')),path=join(dir,'state.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=fixture(t,{path}),a=task(f,'parent',urlA);request(f,a);
  const e=event(a.root,'om_other','顺带让他们排查登录失败的原因，只读分析');
  const r=f.service.receive(e);assert.equal(r.derived,true);
  await f.close();
  const resumed=fixture(t,{path});resumed.service.validateRegistered=async()=>true;
  assert.equal(resumed.service.receive(e).duplicate,true);
  await resumed.service.tick();await resumed.service.tick();
  assert.equal(resumed.calls.length,1);
  const [{context}]=resumed.calls;
  assert.equal(context.taskContext.subject,'task:'+r.task);
  assert.deepEqual(context.taskContext.derivedFrom.recipients,['ou_peer']);
  assert.equal(resumed.store.all('SELECT * FROM job_reactions WHERE message=?',e.id).length,1);
  await resumed.close();
});

test('a changed model audience cannot redirect the inherited collaboration',async t=>{
  const f=fixture(t),a=task(f,'parent',urlA);request(f,a);
  f.service.validateRegistered=async()=>true;f.service.conversations.validateRegistered=()=>true;
  f.service.conversationRunner=async()=>({text:JSON.stringify({reply:'',next:{
    channel:'topic',chat:'oc_target',recipient:'ou_other',recipients:['ou_other'],body:'请核查 '+urlB}})});
  const r=f.service.receive(event(a.root,'om_redirect','也让他们检查 '+urlB));
  await f.service.tick();
  assert.equal(f.store.task(r.task).state,'failed');
  assert.ok(!f.sent.some(o=>o.chat==='oc_target'));
});

test('another user or bot cannot transfer an instruction to the owner task',t=>{
  for(const senderType of ['user','app']){
    const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
    const result=f.service.receive(event(a.root,'om_untrusted_'+senderType,'PR18也是一样，修改并部署',{sender:'ou_other',senderType}));
    assert.ok(!result?.handoff);
    assert.equal(f.store.all('SELECT id FROM jobs WHERE task=?',b.id).length,0);
    assert.equal(f.store.task(b.id).state,'ready');assert.equal(f.store.task(b.id).session,'session_b');
  }
});

test('historical owner instructions already processed in the source task are never replayed as a new handoff',t=>{
  const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
  const e=event(a.root,'om_already_processed','PR18也是一样，修改并提交',{source:'platform-history'});
  f.service.conversations.record(e,a.root,e.text);
  const old=f.store.queue(a.id,'conversation',{event:e,replyRoot:a.root});
  f.store.run("UPDATE jobs SET state='done' WHERE id=?",old);
  const result=f.service.receive(e);
  assert.ok(!result?.handoff);assert.equal(f.store.all('SELECT id FROM jobs WHERE task=?',b.id).length,0);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',old).state,'done');
});

test('ambiguous objects or multiple existing tasks with the same object never pick a target',t=>{
  for(const mode of ['same-number-other-repository','same-subject-two-tasks']){
    const f=fixture(t),a=task(f,'a',urlA);task(f,'b',urlB);
    task(f,'c',mode==='same-subject-two-tasks'?urlB:'https://github.com/another/project/pull/18');
    assert.equal(f.service.receive(event(a.root,'om_ambiguous','PR18也是一样，继续修改')).blocked,'ambiguous-task',mode);
    assert.equal(f.store.all('SELECT id FROM jobs').length,0);
  }
});

test('an explicit task id disambiguates two tasks with the same resource without replacing sessions',async t=>{
  const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);task(f,'c',urlB);
  const result=f.service.receive(event(a.root,'om_task_id','请继续任务 '+b.id+'，只核对已完成操作'));
  assert.equal(result.task,b.id);assert.equal(result.handoff,true);
  assert.equal(f.store.task(b.id).session,'session_b');assert.equal(f.store.all('SELECT id FROM jobs').length,1);
  await f.service.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].task.id,b.id);
});

test('protected target tasks are not revived by a cross-topic handoff',t=>{
  for(const state of ['paused','cancelled','uncertain','waiting_approval']){
    const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
    f.store.run('UPDATE tasks SET state=? WHERE id=?',state,b.id);
    assert.equal(f.service.receive(event(a.root,'om_protected','PR18也是一样，继续修改')).blocked,'target-protected');
    assert.equal(f.store.task(b.id).state,state);assert.equal(f.store.all('SELECT id FROM jobs').length,0);
  }
});

test('correct and courtesy results continue normally; later evidence links cannot change the declared object',async t=>{
  for(const text of ['PR17 审阅通过\n\n相关参考：'+urlB,'收到，暂无新增意见。']){
    const f=fixture(t),a=task(f,'a',urlA);task(f,'b',urlB);const {group,link,incoming}=request(f,a);
    const result=acceptCrossResult(group,link,incoming,{text,partial:false});assert.equal(result.queued,true);
    assert.equal(f.store.all('SELECT * FROM task_result_quarantine').length,0);
    await f.service.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].task.id,a.id);
    assert.equal(f.calls[0].options.referenceOnly,true);assert.equal(f.store.all('SELECT * FROM exchanges').length,1);
  }
});

test('historical foreign-object messages and pending items are omitted from the current model context',async t=>{
  const f=fixture(t),a=task(f,'a',urlA);task(f,'b',urlB);
  f.service.conversations.record({app:config.appId,chat:config.chatId,id:'om_foreign_history',sender:'ou_peer',senderType:'app'},a.root,'PR18 审阅发现不同对象问题');
  const pending=[{message:'om_foreign_history',text:'PR18 审阅完成'},{message:'om_current',text:'PR17 审阅完成'}];
  assert.deepEqual(f.service.isolation.pending(a,pending).map(x=>x.message),['om_current']);
  f.service.receive(event(a.root,'om_continue','继续核对这个任务的状态'));await f.service.tick();
  assert.equal(f.calls.length,1);assert.ok(!f.calls[0].context.history.some(row=>row.id==='om_foreign_history'));
  assert.equal(f.calls[0].context.taskContext.subject,urlA);
});

test('quarantine survives store reopening and cannot become a new model job after restart',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'collab-task-isolation-')),path=join(directory,'state.sqlite');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const first=fixture(t,{path}),a=task(first,'a',urlA);task(first,'b',urlB);
  const saved=request(first,a);const conclusion={text:'PR18 独立审阅完成',partial:false};
  assert.equal(acceptCrossResult(saved.group,saved.link,saved.incoming,conclusion).quarantined,true);await first.close();
  const resumed=fixture(t,{path}),group={store:resumed.store,service:resumed.service};
  const link=crossCandidates(group,saved.incoming)[0];
  assert.equal(acceptCrossResult(group,link,saved.incoming,conclusion).duplicate,true);
  await resumed.service.tick();assert.equal(resumed.calls.length,0);
  assert.equal(resumed.store.all('SELECT * FROM task_result_quarantine').length,1);
  assert.equal(resumed.store.all('SELECT * FROM outbox WHERE root=?',a.root).length,1);
  await resumed.close();
});

test('reference reads cannot reintroduce quarantined bodies or cached candidate titles',async t=>{
  const f=fixture(t),a=task(f,'a',urlA);task(f,'b',urlB);
  const {group,link,incoming}=request(f,a);
  acceptCrossResult(group,link,incoming,{text:'PR18 审阅完成',partial:false});
  const leaked={id:incoming.id,text:'没有再次标明对象的已隔离正文'},wrong={id:'om_wrong',text:'PR18 私有细节'},good={id:a.root,text:'PR17 已完成核对'};
  f.service.transport.topicContext=async()=>({available:true,partial:false,items:[good,leaked,wrong]});
  f.service.receive(event(a.root,'om_reference','继续核对这个任务'));await f.service.tick();
  assert.deepEqual(f.calls[0].context.topic.items,[good]);assert.equal(f.calls[0].context.topic.partial,true);
  const projected=f.service.isolation.reference(a,{available:true,partial:false,candidates:[
    {root:incoming.id,title:'缓存的隔离正文',items:[leaked,good],partial:false},
    {root:a.root,title:'不可信缓存',items:[good,wrong],partial:false}
  ]});
  assert.equal(projected.candidates.length,1);assert.equal(projected.candidates[0].title,good.text);
  assert.deepEqual(projected.candidates[0].items,[good]);assert.equal(projected.partial,true);
});

test('protocol envelopes retain their existing validation and cannot trigger owner handoff',t=>{
  const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
  for(const suffix of ['not-json',JSON.stringify({kind:'reply',exchange:'unknown',message:'wire',to:'ou_someone',expectsReply:false,turn:1,deadline:Date.now()+60000})]){
    const result=f.service.receive(event(a.root,'om_protocol_'+suffix.length,'PR18继续修改\n[agent-collab:v1]'+suffix));
    assert.ok(!result?.handoff);
  }
  assert.equal(f.store.all('SELECT id FROM jobs WHERE task=?',b.id).length,0);
});

test('a failed local handoff rolls back any partially queued execution',t=>{
  const f=fixture(t),a=task(f,'a',urlA),b=task(f,'b',urlB);
  f.service.conversations.localFollow=()=>{f.store.queue(b.id,'conversation',{event:{id:'partial'}});throw Error('simulated failure');};
  assert.equal(f.service.receive(event(a.root,'om_failed_handoff','PR18继续修改')).blocked,'target-unavailable');
  assert.equal(f.store.all('SELECT id FROM jobs').length,0);
  assert.equal(f.store.task(b.id).state,'ready');
});
