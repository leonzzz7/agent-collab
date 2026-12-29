import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {Store,ownerInstruction} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {AwarenessService} from '../lib/awareness-service.mjs';
import {buildAwarenessInput,projectVisibleMessage} from '../lib/awareness-input.mjs';
import {admitObservation,loadObservation} from '../lib/group-observation.mjs';

const config={appId:'cli_long',chatId:'oc_team',chatType:'group',owner:'ou_owner',botId:'ou_bot',
  since:1,project:tmpdir(),runtime:'codex'};
const subject='https://github.com/example/project/pull/17';
const raw=(id,text,{created=Date.now(),sender='ou_owner',type='user',chat=config.chatId,root=null}={})=>({
  message_id:id,chat_id:chat,create_time:String(created),root_id:root,msg_type:'text',
  sender:type==='app'?{sender_type:'app',open_bot_id:sender,id:'cli_bot'}:{sender_type:'user',id:sender},
  body:{content:JSON.stringify({text})}
});

function fixture(t){
  const store=new Store(':memory:'),conversations=new Conversations(store,config),messages=new Map(),reads=[];
  t.after(()=>store.close());
  const task=store.createTask({title:'review '+subject,project:config.project,runtime:config.runtime,owner:config.owner});
  store.run('UPDATE tasks SET session=? WHERE id=?','owner_session',task.id);
  const root='om_old_root',now=Date.now(),old=now-48*60*60*1000;
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
  conversations.record({app:config.appId,chat:config.chatId,id:root,sender:config.owner,senderType:'user'},root,'请检查 '+subject);
  messages.set(root,raw(root,'请检查 '+subject,{created:old}));
  messages.set('om_old_evidence',raw('om_old_evidence','请确认 PR17 的问题 '+subject,
    {created:old+1000,sender:config.botId,type:'app',root}));
  messages.set('om_reply',raw('om_reply','已核查完成',{created:now,sender:'ou_peer'}));
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_reply',sender:'ou_peer',senderType:'user',
    created:now,source:'platform-event',text:'已核查完成'};
  const transport={async getMessage(id){reads.push(id);const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);}};
  return {store,task,root,now,old,messages,event,transport,reads,
    args:{store,config,transport,taskId:task.id,event,evidence:['om_old_evidence'],classificationId:'classification-long'}};
}

test('fresh feedback can use a re-read old same-task topic anchor without granting execution',async t=>{
  const f=fixture(t),phase=f.store.queue(f.task.id,'conversation',{continuationOf:'prior',event:{sender:config.owner,senderType:'user'}});
  const admitted=await admitObservation(f.args);
  assert.equal(admitted.queued,true);
  assert.ok(f.reads.includes('om_reply'));assert.ok(f.reads.includes('om_old_evidence'));
  const job=f.store.one('SELECT * FROM jobs WHERE id=?',admitted.job),input=JSON.parse(job.input);
  assert.equal(job.kind,'group-observation');assert.equal(input.observation,true);assert.equal(input.referenceOnly,true);
  assert.equal(ownerInstruction(input,config.owner),false);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
  assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  const loaded=await loadObservation({...f.args,jobId:admitted.job});
  assert.equal(loaded.task.id,f.task.id);assert.equal(loaded.groupObservation.association,'inferred');
  assert.equal(loaded.groupObservation.evidence[0].message,'om_old_evidence');
  assert.equal(loaded.groupObservation.evidence[0].created,f.old+1000);
  assert.ok(!JSON.stringify(job.input).includes('请确认 PR17'));
  f.messages.get('om_old_evidence').body.content=JSON.stringify({text:'证据后来修改'});
  await assert.rejects(loadObservation({...f.args,jobId:admitted.job}),/变化/);
});

test('old or private feedback is not admitted even when its source task is trusted',async t=>{
  const f=fixture(t),stale=f.now-31*60*1000;
  f.messages.set('om_reply',raw('om_reply','旧反馈',{created:stale,sender:'ou_peer'}));
  await assert.rejects(admitObservation({...f.args,event:{...f.event,created:stale}}));
  await assert.rejects(admitObservation({...f.args,event:{...f.event,chatType:'p2p'}}));
  await assert.rejects(admitObservation({...f.args,event:{...f.event,privateReply:true}}));
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
});

test('an old source must resolve to the same registered group and task',async t=>{
  const f=fixture(t),old=f.old+1000;
  f.messages.set('om_foreign',raw('om_foreign','外群私有内容',{chat:'oc_elsewhere',root:f.root,created:old}));
  await assert.rejects(admitObservation({...f.args,evidence:['om_foreign']}));
  f.messages.set('om_unregistered',raw('om_unregistered','没有登记的旧话题',{root:'om_other',created:old}));
  await assert.rejects(admitObservation({...f.args,evidence:['om_unregistered']}));
  const other=f.store.createTask({title:'other',project:config.project,runtime:config.runtime,owner:config.owner});
  f.store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_other',other.id);
  await assert.rejects(admitObservation({...f.args,evidence:['om_unregistered']}));
  f.messages.set('om_private',raw('om_private','私聊内容',{chat:'oc_private',root:f.root,created:old}));
  await assert.rejects(admitObservation({...f.args,evidence:['om_private']}));
  assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  assert.equal(f.store.all('SELECT * FROM outbox').length,0);
});

test('fresh rootless group feedback can discover a registered old anchor without scanning unrelated old history',async t=>{
  const store=new Store(':memory:'),messages=new Map(),reads=[];new Conversations(store,config);
  const now=Date.now(),old=now-48*60*60*1000,root='om_registered';
  const task=store.createTask({title:'review '+subject,project:config.project,runtime:config.runtime,owner:config.owner});
  store.run('UPDATE tasks SET session=? WHERE id=?','owner_session',task.id);
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
  store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject,message:root}));
  messages.set(root,raw(root,'此前的 PR17 检查 '+subject,{created:old,sender:config.botId,type:'app'}));
  messages.set('om_unrelated',raw('om_unrelated','不相关的很旧记录',{created:old,sender:config.botId,type:'app'}));
  messages.set('om_current',raw('om_current','PR17 结果现在怎么样？',{created:now+1,sender:'ou_peer'}));
  const transport={async getMessage(id){reads.push(id);const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
    async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
    client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
  let input,answerInput,admission,clock=now;
  const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
    classify:async value=>{input=value;const candidate=value.candidates.find(c=>c.kind==='task'&&c.sourceMessages.includes(root));
      assert.ok(candidate,'a verified old registered task anchor must be available');
      return {kind:'followup',candidates:[candidate.key],evidence:[root],replyNeeded:true};},
    answer:async value=>{answerInput=value;return {reply:'我会继续核对。',evidence:[root]};},
    admitObservation:async value=>{admission=value;return {queued:true};}});
  t.after(()=>{svc.stop();store.close();});
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_current',sender:'ou_peer',senderType:'user',
    created:now+1,mentioned:false,text:'PR17 结果现在怎么样？'};
  assert.equal(svc.receive(event,'platform-event').accepted,true);
  clock=now+2;
  await svc.process();
  assert.ok(input.recent.some(row=>row.message===root));
  assert.ok(!JSON.stringify(input).includes('不相关的很旧记录'));
  assert.ok(answerInput.evidence.some(row=>row.message===root));
  assert.equal(admission.taskId,task.id);assert.deepEqual(admission.evidence,[root]);
  assert.ok(reads.includes(root),'old source must be read from the authenticated platform');
  assert.equal(store.all('SELECT * FROM outbox').length,1);
});

test('old delivered native-mention collaboration matches only the addressed bot',async t=>{
  for(const sender of ['ou_peer','ou_intruder']){
    const store=new Store(':memory:'),messages=new Map(),now=Date.now(),old=now-48*60*60*1000;
    new Conversations(store,config);let clock=now,admissions=0,captured;
    const root='om_bot_task',sent='om_sent_request',current='om_peer_result';
    const task=store.createTask({title:'review '+subject,project:config.project,runtime:config.runtime,owner:config.owner});
    store.run('UPDATE tasks SET session=? WHERE id=?','owner_session',task.id);
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
    const out=store.send(config.chatId,root,'请核查');
    store.run("UPDATE outbox SET state='sent',remote=? WHERE id=?",sent,out);
    store.run('INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat) VALUES(?,?,?,?,?,?,?,?,?)',
      config.appId,out,config.chatId,root,'ex_old','ou_peer','topic',sent,config.chatId);
    messages.set(root,raw(root,'请检查 '+subject,{created:old}));
    const request=raw(sent,'@_user_1 请核查 '+subject,{created:old+1000,sender:config.botId,type:'app',root});
    request.mentions=[{id:{open_id:'ou_peer'},key:'@_user_1',name:'peer'}];messages.set(sent,request);
    messages.set(current,raw(current,'核查完成',{created:now+1,sender,type:'app'}));
    const transport={async getMessage(id){const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
      async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
      client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
    const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
      classify:async input=>{captured=input;const candidate=input.candidates.find(c=>c.kind==='task');
        assert.ok(candidate,'a task candidate must be available');
        const source=candidate.sourceMessages.includes(sent)?sent:root;
        return {kind:'followup',candidates:[candidate.key],evidence:[source],replyNeeded:false};},
      admitObservation:async value=>{admissions++;assert.equal(value.taskId,task.id);assert.ok(value.evidence.includes(sent));return {queued:true};}});
    t.after(()=>{svc.stop();store.close();});
    const event={app:config.appId,chat:config.chatId,chatType:'group',id:current,sender,senderType:'app',
      created:now+1,mentioned:false,text:'核查完成'};
    assert.equal(svc.receive(event,'platform-event').accepted,true);clock=now+2;await svc.process();
    assert.ok(captured,'classification ran against bounded same-group evidence');
    if(sender==='ou_peer'){
      assert.ok(captured.recent.some(row=>row.message===sent));assert.equal(admissions,1);
    }else{
      assert.ok(!captured.recent.some(row=>row.message===sent));assert.equal(admissions,0);
    }
    assert.equal(store.all('SELECT * FROM outbox').length,1,'no unsolicited bot reply');
  }
});

test('candidate trimming preserves an old verified native-mention anchor',()=>{
  const now=Date.now(),root='om_old_topic',peer='ou_peer';
  const project=value=>projectVisibleMessage(value,{app:config.appId,chat:config.chatId,botId:config.botId});
  const old=raw('om_old_bot','@_user_1 请核查',{created:now-48*60*60*1000,sender:config.botId,type:'app',root});
  old.mentions=[{id:{open_id:peer},key:'@_user_1'}];
  const current=project(raw('om_now','已完成',{created:now,sender:peer,type:'app'}));
  const recent=[project(old),...Array.from({length:32},(_,index)=>project(raw('om_recent_'+index,'上下文 '+index,
    {created:now-1000+index,sender:config.botId,type:'app',root})))];
  const result=buildAwarenessInput({app:config.appId,chat:config.chatId,botId:config.botId,event:current,recent,
    taskRoots:[{app:config.appId,chat:config.chatId,root,task:'T-123'}],historicalIds:['om_old_bot'],now});
  const candidate=result.input.candidates.find(item=>item.kind==='task');
  assert.ok(candidate);assert.ok(candidate.sourceMessages.includes('om_old_bot'));
  assert.ok(result.input.recent.some(row=>row.message==='om_old_bot'));
  assert.equal(result.input.complete,false,'trimming must be explicit');
  assert.ok(!JSON.stringify(result.input).includes(peer),'platform identities stay local');
});

test('two old task candidates require clarification instead of selecting either task',async t=>{
  const store=new Store(':memory:'),messages=new Map(),now=Date.now(),old=now-48*60*60*1000;
  new Conversations(store,config);let clock=now,admissions=0;
  for(const [root,text] of [['om_root_a','接口限流方案'],['om_root_b','数据库连接方案']]){
    const task=store.createTask({title:text,project:config.project,runtime:config.runtime,owner:config.owner});
    store.run('UPDATE tasks SET session=? WHERE id=?','session_'+root,task.id);
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
    messages.set(root,raw(root,text,{created:old,sender:config.botId,type:'app'}));
  }
  messages.set('om_current_ambiguous',raw('om_current_ambiguous','Baymax，刚才那项怎么样？',{created:now+1,sender:'ou_user'}));
  const transport={async getMessage(id){const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
    async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
    client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
  const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
    classify:async input=>{const selected=input.candidates.filter(c=>c.kind==='task');assert.equal(selected.length,2);
      return {kind:'ambiguous',candidates:selected.map(c=>c.key),evidence:selected.map(c=>c.sourceMessages[0]),replyNeeded:true};},
    admitObservation:async()=>{admissions++;return {queued:true};},
    answer:async()=>{throw Error('ambiguous alternatives must not choose an answer');}});
  t.after(()=>{svc.stop();store.close();});
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_current_ambiguous',sender:'ou_user',senderType:'user',
    created:now+1,mentioned:false,text:'Baymax，刚才那项怎么样？'};
  assert.equal(svc.receive(event,'platform-event').accepted,true);clock=now+2;await svc.process();
  const notices=store.all('SELECT body FROM outbox');assert.equal(notices.length,1);
  assert.match(notices[0].body,/不确定/);assert.match(notices[0].body,/接口限流方案/);assert.match(notices[0].body,/数据库连接方案/);
  assert.equal(admissions,0);
});

test('a uniquely referenced old object is found beyond 100 newer unrelated task roots',async t=>{
  const store=new Store(':memory:'),messages=new Map(),reads=[],now=Date.now(),old=now-48*60*60*1000;
  new Conversations(store,config);let clock=now,admission,captured;
  function addTask(root,taskSubject,session){
    const task=store.createTask({title:'subject '+taskSubject,project:config.project,runtime:config.runtime,owner:config.owner});
    store.run('UPDATE tasks SET session=? WHERE id=?',session,task.id);
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
    store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject:taskSubject,message:root}));
    messages.set(root,raw(root,'这是此前任务 '+taskSubject,{created:old,sender:config.botId,type:'app'}));
    return task;
  }
  const target=addTask('om_target_old',subject,'session_target_old');
  for(let i=0;i<110;i++)addTask('om_noise_'+i,`https://github.com/example/project/pull/${10000+i}`,'session_noise_'+i);
  messages.set('om_current_indexed',raw('om_current_indexed','Baymax，PR #17 现在进展如何？',{created:now+1,sender:'ou_user'}));
  const transport={async getMessage(id){reads.push(id);const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
    async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
    client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
  const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
    classify:async input=>{captured=input;const candidate=input.candidates.find(c=>c.sourceMessages.includes('om_target_old'));
      assert.ok(candidate);assert.equal(candidate.kind,'task');
      return {kind:'followup',candidates:[candidate.key],evidence:['om_target_old'],replyNeeded:false};},
    admitObservation:async value=>{admission=value;return {queued:true};}});
  t.after(()=>{svc.stop();store.close();});
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_current_indexed',sender:'ou_user',senderType:'user',
    created:now+1,mentioned:false,text:'Baymax，PR #17 现在进展如何？'};
  assert.equal(svc.receive(event,'platform-event').accepted,true);clock=now+2;await svc.process();
  assert.ok(captured.recent.some(row=>row.message==='om_target_old'));
  assert.equal(admission.taskId,target.id);assert.deepEqual(admission.evidence,['om_target_old']);
  assert.ok(reads.includes('om_target_old'));
  assert.ok(new Set(reads).size<=8,'historical platform reads remain bounded even with many tasks');
  assert.equal(store.all('SELECT * FROM outbox').length,0);
});

test('a model cannot choose an ambiguous PR number or a duplicated task subject',async t=>{
  for(const duplicateSubject of [false,true]){
    const store=new Store(':memory:'),messages=new Map(),now=Date.now(),old=now-48*60*60*1000;
    new Conversations(store,config);let clock=now,admissions=0,answerCalls=0,classifications=0;
    const subjects=[subject,duplicateSubject?subject:'https://github.com/another/repo/pull/17'];
    for(let index=0;index<subjects.length;index++){
      const root='om_ambiguous_'+index,task=store.createTask({title:'task '+index,project:config.project,runtime:config.runtime,owner:config.owner});
      store.run('UPDATE tasks SET session=? WHERE id=?','session_ambiguous_'+index,task.id);
      store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
      store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject:subjects[index],message:root}));
      messages.set(root,raw(root,'历史任务 '+subjects[index],{created:old,sender:config.botId,type:'app'}));
    }
    const current='om_ambiguous_event';
    messages.set(current,raw(current,'Baymax，PR #17 处理得怎么样？',{created:now+1,sender:'ou_user'}));
    const transport={async getMessage(id){const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
      async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
      client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
    const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
      // Even a model that incorrectly asserts a single match cannot decide
      // between different repositories or two tasks bound to one object.
      classify:async input=>{classifications++;const candidate=input.candidates.find(c=>c.kind==='task');assert.ok(candidate);
        return {kind:'followup',candidates:[candidate.key],evidence:[candidate.sourceMessages[0]],replyNeeded:true};},
      admitObservation:async()=>{admissions++;return {queued:true};},
      answer:async()=>{answerCalls++;return {reply:'选了一个',evidence:['om_ambiguous_0']};}});
    t.after(()=>{svc.stop();store.close();});
    const event={app:config.appId,chat:config.chatId,chatType:'group',id:current,sender:'ou_user',senderType:'user',
      created:now+1,mentioned:false,text:'Baymax，PR #17 处理得怎么样？'};
    assert.equal(svc.receive(event,'platform-event').accepted,true);clock=now+2;await svc.process();
    assert.equal(classifications,1);assert.equal(admissions,0);assert.equal(answerCalls,0);
    const notices=store.all('SELECT body FROM outbox');assert.equal(notices.length,1);
    assert.match(notices[0].body,/补充|确认|不确定/);
    assert.equal(svc.receive(event,'platform-event').duplicate,true);await svc.process();
    assert.equal(store.all('SELECT * FROM outbox').length,1);
  }
});

test('a short PR reference without a verified subject asks for context rather than binding',async t=>{
  const store=new Store(':memory:'),messages=new Map(),now=Date.now(),old=now-48*60*60*1000;
  new Conversations(store,config);let clock=now,admissions=0,answers=0;
  const root='om_unbound_subject',task=store.createTask({title:'尚未绑定对象',project:config.project,runtime:config.runtime,owner:config.owner});
  store.run('UPDATE tasks SET session=? WHERE id=?','session_unbound',task.id);
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,root,task.id);
  messages.set(root,raw(root,'这是之前的任务',{created:old,sender:config.botId,type:'app'}));
  messages.set('om_no_subject_event',raw('om_no_subject_event','Baymax，PR #17 结果怎么样？',{created:now+1,sender:'ou_user'}));
  const transport={async getMessage(id){const value=messages.get(id);if(!value)throw Error('unavailable');return structuredClone(value);},
    async history(_chat,{start}){return {items:[...messages.values()].filter(row=>Number(row.create_time)>=start*1000),hasMore:false};},
    client:{im:{message:{list:async()=>({code:0,data:{items:[],has_more:false}})}}}};
  const svc=new AwarenessService(store,transport,config,{clock:()=>clock,
    classify:async input=>{const candidate=input.candidates.find(c=>c.kind==='task');assert.ok(candidate);
      return {kind:'followup',candidates:[candidate.key],evidence:[root],replyNeeded:true};},
    admitObservation:async()=>{admissions++;return {queued:true};},
    answer:async()=>{answers++;return {reply:'已处理',evidence:[root]};}});
  t.after(()=>{svc.stop();store.close();});
  const event={app:config.appId,chat:config.chatId,chatType:'group',id:'om_no_subject_event',sender:'ou_user',senderType:'user',
    created:now+1,mentioned:false,text:'Baymax，PR #17 结果怎么样？'};
  assert.equal(svc.receive(event,'platform-event').accepted,true);clock=now+2;await svc.process();
  assert.equal(admissions,0);assert.equal(answers,0);
  const notices=store.all('SELECT body FROM outbox');assert.equal(notices.length,1);
  assert.match(notices[0].body,/补充|确认|不确定/);
});
