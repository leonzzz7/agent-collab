import test from 'node:test';
import assert from 'node:assert/strict';
import {Store,ownerInstruction,addObservationHold,hasObservationHold} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';

test('observed owner messages are not treated as fresh owner instructions and do not cancel a queued stage',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const task=store.createTask({title:'continuing work',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  const stage=store.queue(task.id,'conversation',{continuationOf:'previous',event:{sender:'ou_owner',senderType:'user'}});
  const observed={observation:true,event:{sender:'ou_owner',senderType:'user',text:'群聊事实'}};
  assert.equal(ownerInstruction(observed,task.owner),false);
  store.queue(task.id,'conversation',observed);
  assert.equal(store.one('SELECT state FROM jobs WHERE id=?',stage).state,'pending');
  assert.equal(ownerInstruction({...observed,observation:false},task.owner),true);
});

test('pending observations block only their own continuation while retries wait',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const a=store.createTask({title:'first',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  const b=store.createTask({title:'second',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  const phase=store.queue(a.id,'conversation',{continuationOf:'prior',event:{sender:'ou_owner',senderType:'user'}});
  const observation=store.queue(a.id,'group-observation',{observation:true,referenceOnly:true,observationMessage:'om_obs'});
  store.run('INSERT INTO meta VALUES(?,?)','observation:retry:'+observation,String(Date.now()+60000));
  assert.equal(store.nextJob(),undefined);
  const other=store.queue(b.id,'conversation',{event:{sender:'ou_peer',senderType:'user'}});
  assert.equal(store.nextJob().id,other);
  store.run("UPDATE jobs SET state='done' WHERE id=?",other);
  const instruction=store.queue(a.id,'conversation',{event:{sender:'ou_owner',senderType:'user',text:'请检查'}});
  assert.equal(store.nextJob().id,instruction);
  assert.equal(store.one('SELECT state FROM jobs WHERE id=?',phase).state,'cancelled');
  store.run("UPDATE jobs SET state='done' WHERE id=?",instruction);
  store.run('UPDATE meta SET value=? WHERE key=?',String(Date.now()-1),'observation:retry:'+observation);
  assert.equal(store.nextJob().id,observation);
});

test('registered intake barriers block only their task phase and are optional on older databases',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const a=store.createTask({title:'first',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  const b=store.createTask({title:'second',project:'/tmp',runtime:'codex',owner:'ou_owner'});
  const phase=store.queue(a.id,'conversation',{continuationOf:'prior',event:{sender:'ou_owner',senderType:'user'}});
  assert.equal(store.nextJob().id,phase);
  store.db.exec(`CREATE TABLE awareness_intake_barriers(app TEXT,chat TEXT,message TEXT,task TEXT,delivery TEXT,root TEXT,state TEXT,created INTEGER,
    PRIMARY KEY(app,chat,message,task))`);
  store.run("INSERT INTO awareness_intake_barriers VALUES('cli_app','oc_group','om_source',?,'out','om_root','pending',?)",a.id,Date.now());
  assert.equal(store.nextJob(),undefined);
  const other=store.queue(b.id,'conversation',{event:{sender:'ou_peer',senderType:'user'}});
  assert.equal(store.nextJob().id,other);store.run("UPDATE jobs SET state='done' WHERE id=?",other);
  store.run("UPDATE awareness_intake_barriers SET state='blocked' WHERE task=?",a.id);
  assert.equal(store.nextJob(),undefined,'an expired unresolved feedback remains a barrier');
  store.run("UPDATE awareness_intake_barriers SET state='released' WHERE task=?",a.id);
  assert.equal(store.nextJob().id,phase);
  store.run("UPDATE awareness_intake_barriers SET state='pending' WHERE task=?",a.id);
  const explicit=store.queue(a.id,'conversation',{event:{sender:'ou_owner',senderType:'user',text:'请继续'}});
  assert.equal(store.nextJob().id,explicit);
  assert.equal(store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
  assert.equal(JSON.parse(store.one('SELECT input FROM jobs WHERE id=?',explicit).input).referenceOnly,true);
});

test('only the bound owner can explicitly disregard one uniquely identified blocked feedback',t=>{
  const f=heldStore(t);
  f.store.db.exec(`CREATE TABLE awareness_intake_barriers(app TEXT,chat TEXT,message TEXT,task TEXT,delivery TEXT,root TEXT,state TEXT,created INTEGER,
    PRIMARY KEY(app,chat,message,task))`);
  f.store.run("INSERT INTO awareness_intake_barriers VALUES('cli_app','oc_group','om_source',?,'out','om_root','blocked',?)",f.task.id,f.createdAt);
  for(const input of [f.owner('谢谢'),f.owner('确认一下'),f.owner('忽略此反馈并继续',{sender:'ou_other'}),
    f.owner('忽略此反馈并继续',{created:f.createdAt-1}),f.owner('忽略此反馈并继续',{root:'om_other',parent:'om_other'})]){
    const job=f.store.queue(f.task.id,'conversation',input);
    if(input.event.sender===f.config.owner)assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',job).input).referenceOnly,true);
    assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers WHERE message=?','om_source').state,'blocked');
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'pending');
  }
  const job=f.store.queue(f.task.id,'conversation',f.owner('忽略此反馈并继续',{id:'om_decision'}));
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers WHERE message=?','om_source').state,'released');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'cancelled');
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',job).input).referenceOnly,undefined);
});

test('multiple blocked feedbacks require a specific delivered report or message',t=>{
  const f=heldStore(t);
  f.store.db.exec(`CREATE TABLE awareness_intake_barriers(app TEXT,chat TEXT,message TEXT,task TEXT,delivery TEXT,root TEXT,state TEXT,created INTEGER,
    PRIMARY KEY(app,chat,message,task)); CREATE TABLE awareness_barrier_reports(app TEXT,chat TEXT,message TEXT,task TEXT,root TEXT,owner TEXT,outbox TEXT,state TEXT,created INTEGER);`);
  for(const message of ['om_a','om_b'])f.store.run("INSERT INTO awareness_intake_barriers VALUES('cli_app','oc_group',?,?,'out','om_root','blocked',?)",message,f.task.id,f.createdAt);
  const ambiguous=f.store.queue(f.task.id,'conversation',f.owner('忽略此反馈并继续'));
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',ambiguous).input).referenceOnly,true);
  assert.equal(f.store.one("SELECT COUNT(*) n FROM awareness_intake_barriers WHERE state='blocked'").n,2);
  const out=f.store.send(f.config.chatId,'om_root','report');f.store.run("UPDATE outbox SET state='sent',remote='om_report' WHERE id=?",out);
  f.store.run("INSERT INTO awareness_barrier_reports VALUES('cli_app','oc_group','om_a',?,'om_root','ou_owner',?,'queued',?)",f.task.id,out,Date.now());
  const direct=f.store.queue(f.task.id,'conversation',f.owner('忽略此反馈并继续',{id:'om_selected',parent:'om_report'}));
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers WHERE message=?','om_a').state,'released');
  assert.equal(f.store.one('SELECT state FROM awareness_intake_barriers WHERE message=?','om_b').state,'blocked');
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',direct).input).referenceOnly,true);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'pending');
});

function heldStore(t){
  const store=new Store(':memory:'),config={appId:'cli_app',chatId:'oc_group',owner:'ou_owner',botId:'ou_bot',runtime:'codex',project:'/tmp'};
  new Conversations(store,config);store.boundOwner=config.owner;t.after(()=>store.close());
  const task=store.createTask({title:'first',project:'/tmp',runtime:'codex',owner:config.owner});
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,'om_root',task.id);
  store.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject:'https://github.com/example/project/pull/17'}));
  const phase=store.queue(task.id,'conversation',{continuationOf:'prior',event:{sender:config.owner,senderType:'user'}});
  const createdAt=Date.now()-1000;
  const hold=(job,reason='decision',message='om_source')=>({job,message,reason,root:'om_root',app:config.appId,
    chat:config.chatId,owner:config.owner,createdAt});
  const owner=(text,extra={})=>({event:{app:config.appId,chat:config.chatId,chatType:'group',id:'om_input',root:'om_root',
    parent:'om_root',sender:config.owner,senderType:'user',source:'platform-event',created:Date.now(),text,...extra},replyRoot:'om_root'});
  return {store,task,phase,hold,owner,createdAt,config};
}

test('only a fresh bound owner decision in the original topic releases the matching hold',t=>{
  const f=heldStore(t);addObservationHold(f.store,f.task.id,f.hold('job_1','sensitive'));
  for(const input of [f.owner('谢谢'),f.owner('确认一下'),f.owner('同意'),
    f.owner('同意合码 PR #17'),f.owner('同意删除 PR #17'),f.owner('同意合码 PR #18'),f.owner('同意合码 PR #17',{sender:'ou_other'}),
    f.owner('同意合码 PR #17',{created:f.createdAt-1}),f.owner('同意合码 PR #17',{root:'om_other',parent:'om_other'})]){
    const id=f.store.queue(f.task.id,'conversation',input);
    if(input.event.sender===f.config.owner){
      const queued=JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',id).input);
      assert.equal(queued.referenceOnly,true);assert.equal(queued.observation,true);
    }
    assert.ok(hasObservationHold(f.store,f.task.id,'job_1'));
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'pending');
  }
  const id=f.store.queue(f.task.id,'conversation',f.owner('不同意'));
  assert.equal(hasObservationHold(f.store,f.task.id,'job_1'),false);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'cancelled');
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',id).input).referenceOnly,undefined);
});

test('multiple holds remain separate until the owner targets a specific report',t=>{
  const f=heldStore(t);addObservationHold(f.store,f.task.id,f.hold('job_1','decision','om_source1'));
  addObservationHold(f.store,f.task.id,f.hold('job_2','sensitive','om_source2'));
  const ambiguous=f.store.queue(f.task.id,'conversation',f.owner('同意'));
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',ambiguous).input).referenceOnly,true);
  assert.ok(hasObservationHold(f.store,f.task.id,'job_1'));assert.ok(hasObservationHold(f.store,f.task.id,'job_2'));
  f.store.db.exec('CREATE TABLE group_observation_reports(app TEXT,chat TEXT,job TEXT,outbox TEXT)');
  const out=f.store.send(f.config.chatId,'om_root','report');
  f.store.run("UPDATE outbox SET state='sent',remote='om_report1' WHERE id=?",out);
  f.store.run('INSERT INTO group_observation_reports VALUES(?,?,?,?)',f.config.appId,f.config.chatId,'job_1',out);
  const direct=f.store.queue(f.task.id,'conversation',f.owner('不同意',{parent:'om_report1',id:'om_direct'}));
  assert.equal(hasObservationHold(f.store,f.task.id,'job_1'),false);assert.ok(hasObservationHold(f.store,f.task.id,'job_2'));
  assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',direct).input).referenceOnly,true);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'pending');
  f.store.queue(f.task.id,'conversation',f.owner('不同意',{id:'om_second'}));
  assert.equal(hasObservationHold(f.store,f.task.id,'job_2'),false);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'cancelled');
});

test('generic approval or retry cannot resume an unverified old decision or blocked observation',t=>{
  for(const [reason,text] of [['decision','同意'],['decision','同意删除 PR #17'],['blocked','重试'],['blocked','继续']]){
    const f=heldStore(t);addObservationHold(f.store,f.task.id,f.hold('job_1',reason));
    const job=f.store.queue(f.task.id,'conversation',f.owner(text));
    assert.ok(hasObservationHold(f.store,f.task.id,'job_1'),`${reason}: ${text}`);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.phase).state,'pending');
    assert.equal(JSON.parse(f.store.one('SELECT input FROM jobs WHERE id=?',job).input).referenceOnly,true);
  }
});
