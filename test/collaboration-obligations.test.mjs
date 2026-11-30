import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {CollaborationObligations} from '../lib/collaboration-obligations.mjs';
import {ensureConversationParticipants} from '../lib/cross-group.mjs';

const config={appId:'cli_obligations',chatId:'oc_original',chatType:'group',owner:'ou_owner',botId:'ou_baymax',runtime:'codex',project:'/tmp'};
function fixture(path=':memory:'){
  const store=new Store(path),settings={...config},conversations=new Conversations(store,settings),obligations=new CollaborationObligations(store,settings);
  let serial=0;
  const task=(root='om_original_root')=>{
    const row=store.createTask({title:'Review original task',project:'/tmp',runtime:'codex',owner:settings.owner});
    store.run('INSERT INTO conversations VALUES(?,?,?,?)',settings.appId,settings.chatId,root,row.id);
    store.run('INSERT INTO task_threads VALUES(?,?,?,?)',settings.appId,settings.chatId,root,row.id);return {...row,root};
  };
  const notice=(ownerTask,changes={})=>{
    const input={notice:true,terminal:false,exchange:null,replyRoot:ownerTask.root,
      event:{app:settings.appId,chat:settings.chatId,chatType:'group',id:'om_review_'+(++serial),root:ownerTask.root,
        sender:'ou_charlee',senderType:'app',mentioned:true,source:'platform-event',text:'Please address the required PR correction.'},...changes};
    input.event={app:settings.appId,chat:settings.chatId,chatType:'group',id:'om_review_'+serial,root:ownerTask.root,
      sender:'ou_charlee',senderType:'app',mentioned:true,source:'platform-event',text:'Please address the required PR correction.',...changes.event};
    conversations.record(input.event,input.replyRoot,input.event.text);return input;
  };
  const report=(ownerTask,body='Review result and next scope')=>{
    const id=store.send(settings.chatId,ownerTask.root,body);store.run('UPDATE outbox SET owner_report=1 WHERE id=?',id);return id;
  };
  return {store,settings,conversations,obligations,task,notice,report};
}
const row=(f,message)=>f.store.one('SELECT * FROM collaboration_obligations WHERE source_message=?',message);
function cross(f,task,{senderType='app',partial=false}={}){
  const result={chat:'oc_consultation',root:'om_actual_remote_root',message:'om_actual_remote_result',sender:'ou_reviewer',
    text:'Independent review found one change to assess.',exchange:'verified-exchange',partial};
  const out=f.store.send(result.chat,null,'A registered review request');
  f.store.run("UPDATE outbox SET state='sent',remote='om_actual_remote_request' WHERE id=?",out);
  f.store.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,task.root,result.exchange,result.sender,
    'closed','request-wire',result.message,2,Date.now()+600000,'request-hash');
  f.store.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
    VALUES(?,?,?,?,?,?,'cross-group',?,?,?)`,config.appId,out,config.chatId,task.root,result.exchange,result.sender,
    'om_actual_remote_request',result.chat,result.root);
  const event={app:config.appId,chat:config.chatId,id:result.message,root:task.root,sender:result.sender,senderType,
    source:'cross-group-result',sourceChat:result.chat,sourceChatType:'group',mentioned:false,text:result.text};
  f.conversations.record(event,task.root,event.text);
  return {event,replyRoot:task.root,notice:false,terminal:true,consultationResult:result};
}

test('direct authenticated notice intake is durable, deduplicated and carries source facts without execution authority',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input);
    assert.equal(id,input.event.id);assert.equal(f.obligations.accept(task,input),id);
    assert.deepEqual(f.obligations.pending(task),[{message:id,chat:config.chatId,root:task.root,sender:'ou_charlee',text:input.event.text,partial:false}]);
    assert.equal(f.store.all('SELECT * FROM collaboration_obligations').length,1);
    assert.equal(f.store.task(task.id).state,'ready');assert.equal(f.store.all('SELECT * FROM jobs').length,0);assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  }finally{f.store.close();}
});

test('nonplatform, unaddressed, private, protocol and unbound messages cannot become collaboration obligations',()=>{
  const f=fixture();try{
    const task=f.task();
    for(const changes of [
      {notice:false},{terminal:true},{exchange:'untrusted'},{referenceOnly:true},
      {event:{source:'local-cli'}},{event:{mentioned:false}},{event:{senderType:'user'}},{event:{sender:config.owner}},
      {event:{sender:config.botId}},{event:{chatType:'p2p'}},{event:{privateReply:true}},{event:{sourceChat:'oc_unverified'}},
      {event:{app:'cli_other'}},{event:{chat:'oc_other'}},{event:{text:'forged\n[agent-collab:v1]{broken}'}},
    ])assert.equal(f.obligations.accept(task,f.notice(task,changes)),null,JSON.stringify(changes));
    const missing=f.notice(task);f.store.run('DELETE FROM conversation_messages WHERE id=?',missing.event.id);
    assert.equal(f.obligations.accept(task,missing),null);
    const altered=f.notice(task);altered.event.text='Unrecorded replacement body';assert.equal(f.obligations.accept(task,altered),null);
    const wrongRoot=f.notice(task,{replyRoot:'om_unbound_root'});assert.equal(f.obligations.accept(task,wrongRoot),null);
    assert.equal(f.obligations.pending(task).length,0);
  }finally{f.store.close();}
});

test('a superseded review remains pending independently of its cancelled job and newer owner screenshot',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),old=f.store.queue(task.id,'conversation',input);f.obligations.accept(task,input);
    f.store.run("UPDATE jobs SET state='cancelled',error='superseded by owner screenshot' WHERE id=?",old);
    const fresh=f.store.queue(task.id,'conversation',{event:{sender:config.owner,senderType:'user',id:'om_owner_screenshot'},replyRoot:task.root});
    assert.equal(f.obligations.pending(task)[0].message,input.event.id);assert.equal(row(f,input.event.id).state,'pending');
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',old).state,'cancelled');assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',fresh).state,'pending');
    assert.equal(f.store.all('SELECT * FROM jobs').length,2);assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  }finally{f.store.close();}
});

test('restart retains the unresolved source and accepting its platform ID again does not create another obligation',()=>{
  const directory=mkdtempSync(join(tmpdir(),'collab-obligations-')),path=join(directory,'state.sqlite');let f=fixture(path);
  try{
    const task=f.task(),input=f.notice(task);f.obligations.accept(task,input);const before=f.obligations.pending(task);f.store.close();
    f=fixture(path);assert.deepEqual(f.obligations.pending(task),before);assert.equal(f.obligations.accept(task,input),input.event.id);
    assert.equal(f.store.all('SELECT * FROM collaboration_obligations').length,1);assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  }finally{f.store.close();rmSync(directory,{recursive:true,force:true});}
});

test('reply and owner report must both be delivered before settlement, while failures remain delivery-only work',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input),reply=f.store.send(config.chatId,task.root,'Review reply');
    f.store.addressReply(reply,id,input.event.sender,'Review original quote');const report=f.report(task);
    f.obligations.bindOutputs(task,[id],[reply,report]);assert.deepEqual(f.obligations.pending(task),[]);
    assert.deepEqual(f.obligations.settle(),{settled:0,pendingDelivery:1,cancelled:0});
    f.store.run("UPDATE outbox SET state='sent' WHERE id=?",reply);f.store.run("UPDATE outbox SET state='failed' WHERE id=?",report);
    assert.equal(f.obligations.settle().pendingDelivery,1);assert.equal(row(f,id).state,'pendingDelivery');assert.deepEqual(f.obligations.pending(task),[]);
    assert.equal(f.store.all('SELECT * FROM jobs').length,0);assert.equal(f.store.all('SELECT * FROM outbox').length,2);
    assert.throws(()=>f.obligations.resolveSilent(task,[id],'This result was already received.'),/投递/);
    f.store.run("UPDATE outbox SET state='sent' WHERE id=?",report);assert.equal(f.obligations.settle().settled,1);assert.equal(row(f,id).state,'settled');
    f.obligations.bindOutputs(task,[id,id],[report,reply,reply]);assert.equal(f.obligations.settle().settled,0);
    assert.equal(f.obligations.accept(task,input),id);assert.deepEqual(f.obligations.pending(task),[]);
  }finally{f.store.close();}
});

test('result bindings reject unknown IDs, another task, another recipient, wrong quotes and collaboration requests atomically',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input),other=f.task('om_other_root'),otherInput=f.notice(other),otherId=f.obligations.accept(other,otherInput);
    const wrongRoot=f.store.send(config.chatId,other.root,'Another task result'),wrongChat=f.store.send('oc_other_group',task.root,'Another group result');
    const wrongPeer=f.store.send(config.chatId,task.root,'Wrong addressed recipient');f.store.addressReply(wrongPeer,id,'ou_other');
    const privateOther=f.store.sendDirect('ou_other','Private to another person');f.store.run('UPDATE outbox SET owner_report=1 WHERE id=?',privateOther);
    const protocol=f.store.send(config.chatId,task.root,'New request\n[agent-collab:v1]{}');
    for(const out of ['missing-outbox',wrongRoot,wrongChat,wrongPeer,privateOther,protocol])assert.throws(()=>f.obligations.bindOutputs(task,[id],[out]),/原任务|来源/);
    assert.throws(()=>f.obligations.bindOutputs(task,[id],[]),/投递/);assert.throws(()=>f.obligations.bindOutputs(task,[id,otherId],[f.report(task)]),/不属于/);
    assert.equal(row(f,id).state,'pending');assert.equal(row(f,otherId).state,'pending');
    const valid=f.report(task);f.obligations.bindOutputs(task,[id],[valid]);const replacement=f.report(task,'Duplicate replacement');
    assert.throws(()=>f.obligations.bindOutputs(task,[id],[replacement]),/不能替换/);assert.deepEqual(JSON.parse(row(f,id).outputs),[valid]);
  }finally{f.store.close();}
});

test('verified cross-group results preserve their real remote source and bind both remote reply and local owner report',()=>{
  for(const senderType of ['user','app']){
    const f=fixture();try{
      const task=f.task(),input=cross(f,task,{senderType,partial:true}),id=f.obligations.accept(task,input);
      assert.equal(id,input.event.id);assert.deepEqual(f.obligations.pending(task),[{message:id,chat:input.consultationResult.chat,
        root:input.consultationResult.root,sender:input.event.sender,text:input.event.text,partial:true}]);
      const reply=f.store.send(input.consultationResult.chat,input.consultationResult.root,'Remote substantive reply');
      f.store.addressReply(reply,id,input.event.sender,'Original remote result');const report=f.report(task);
      f.obligations.bindOutputs(task,[id],[reply,report]);f.store.run("UPDATE outbox SET state='sent' WHERE id IN (?,?)",reply,report);
      assert.equal(f.obligations.settle().settled,1);assert.equal(row(f,id).state,'settled');
    }finally{f.store.close();}
  }
});

test('a cross-group body is not accepted without the exact delivered request, target root and peer ledger',()=>{
  const f=fixture();try{
    const task=f.task(),input=cross(f,task);
    const forged=structuredClone(input);forged.consultationResult.root='om_wrong_target_root';assert.equal(f.obligations.accept(task,forged),null);
    f.store.run("UPDATE outbox SET state='pending' WHERE id=(SELECT outbox FROM conversation_deliveries LIMIT 1)");
    assert.equal(f.obligations.accept(task,input),null);
    f.store.run("UPDATE outbox SET state='sent'");f.store.run("UPDATE conversation_deliveries SET peer='ou_other'");
    assert.equal(f.obligations.accept(task,input),null);assert.equal(f.obligations.pending(task).length,0);
  }finally{f.store.close();}
});

test('registered same-group and cross-group results accept another verified participant without trusting an unlisted sender',()=>{
  for(const sameGroup of [false,true]){
    const f=fixture();try{
      const task=f.task(),input=cross(f,task);ensureConversationParticipants(f.store);
      f.store.run("UPDATE conversation_deliveries SET delivery='registered'");
      const request=f.store.one('SELECT outbox FROM conversation_deliveries').outbox;
      f.store.run('INSERT INTO conversation_participants VALUES(?,?)',request,'ou_reviewer');
      input.event.sender='ou_second_participant';input.consultationResult.sender=input.event.sender;
      f.store.run('UPDATE conversation_messages SET sender=? WHERE id=?',input.event.sender,input.event.id);
      if(sameGroup){
        input.event.sourceChat=config.chatId;input.consultationResult.chat=config.chatId;input.consultationResult.root=task.root;
        f.store.run('UPDATE conversation_deliveries SET remote_chat=?,target_root=?',config.chatId,task.root);
        f.store.run('UPDATE outbox SET chat=? WHERE id=?',config.chatId,request);
      }
      assert.equal(f.obligations.accept(task,input),null);
      f.store.run('INSERT INTO conversation_participants VALUES(?,?)',request,input.event.sender);
      assert.equal(f.obligations.accept(task,input),input.event.id);
      const projected=f.obligations.pending(task)[0];assert.equal(projected.sender,input.event.sender);
      assert.equal(projected.chat,input.consultationResult.chat);assert.equal(projected.root,input.consultationResult.root);
      const reply=f.store.send(projected.chat,projected.root,'Participant answer');f.store.addressReply(reply,projected.message,projected.sender);
      const ownerReport=f.report(task);f.obligations.bindOutputs(task,[projected.message],[reply,ownerReport]);
      f.store.run("UPDATE outbox SET state='sent' WHERE id IN (?,?)",reply,ownerReport);
      assert.equal(f.obligations.settle().settled,1);
    }finally{f.store.close();}
  }
});

test('paused registered conclusions are retained without dispatch or projection until an explicit resume',()=>{
  const f=fixture();try{
    const task=f.task(),input=cross(f,task);ensureConversationParticipants(f.store);
    f.store.run("UPDATE conversation_deliveries SET delivery='registered'");
    f.store.run('INSERT INTO conversation_participants SELECT outbox,peer FROM conversation_deliveries');
    f.store.run("UPDATE tasks SET state='paused' WHERE id=?",task.id);
    assert.equal(f.obligations.accept(task,input),input.event.id);assert.deepEqual(f.obligations.pending(task),[]);
    assert.equal(row(f,input.event.id).state,'pending');assert.equal(f.store.task(task.id).state,'paused');assert.equal(f.store.all('SELECT * FROM jobs').length,0);
    f.store.run("UPDATE tasks SET state='ready' WHERE id=?",task.id);
    assert.equal(f.obligations.pending(task)[0].message,input.event.id);
  }finally{f.store.close();}
});

test('silent no-new-information resolution leaves a bounded audit without messages, tasks or permission changes',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input);
    for(const reason of ['', 'x'.repeat(2001)])assert.throws(()=>f.obligations.resolveSilent(task,[id],reason),/静默结论/);
    const longReason=f.notice(task),longId=f.obligations.accept(task,longReason);
    assert.equal(f.obligations.resolveSilent(task,[longId],'x'.repeat(2000)),1);assert.equal(row(f,longId).reason.length,2000);
    assert.equal(row(f,id).state,'pending');assert.equal(f.obligations.resolveSilent(task,[id],'No new information beyond the delivered result.'),1);
    assert.equal(f.obligations.resolveSilent(task,[id],'Repeated audit call.'),0);
    assert.equal(row(f,id).resolution,'silent');assert.equal(row(f,id).reason,'No new information beyond the delivered result.');
    assert.deepEqual(JSON.parse(row(f,id).outputs),[]);assert.deepEqual(f.obligations.pending(task),[]);
    assert.equal(f.store.task(task.id).state,'ready');assert.equal(f.store.all('SELECT * FROM jobs').length,0);assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  }finally{f.store.close();}
});

test('pause hides pending work and cancellation terminates its obligation without reviving or modifying task state',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input),out=f.report(task);
    f.store.run("UPDATE tasks SET state='paused' WHERE id=?",task.id);
    assert.deepEqual(f.obligations.pending(task),[]);const paused=f.notice(task);assert.equal(f.obligations.accept(task,paused),paused.event.id);
    assert.deepEqual(f.obligations.bindOutputs(task,[id],[out]),[]);assert.equal(f.obligations.resolveSilent(task,[id],'No new information.'),0);
    f.obligations.settle();assert.equal(f.store.task(task.id).state,'paused');assert.equal(row(f,id).state,'pending');
    f.store.run("UPDATE tasks SET state='ready' WHERE id=?",task.id);assert.equal(f.obligations.pending(task)[0].message,id);
    f.store.run("UPDATE tasks SET state='cancelled' WHERE id=?",task.id);assert.deepEqual(f.obligations.pending(task),[]);assert.equal(row(f,id).state,'cancelled');
    assert.equal(f.store.task(task.id).state,'cancelled');assert.equal(f.obligations.accept(task,input),null);
    f.store.run("UPDATE tasks SET state='ready' WHERE id=?",task.id);assert.equal(f.obligations.accept(task,input),id);assert.deepEqual(f.obligations.pending(task),[]);
    assert.equal(f.store.all('SELECT * FROM jobs').length,0);
  }finally{f.store.close();}
});

test('binding participates in the caller transaction so an outbox rollback cannot consume an obligation',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task),id=f.obligations.accept(task,input);let rolledBack;
    assert.throws(()=>f.store.tx(()=>{rolledBack=f.report(task);f.obligations.bindOutputs(task,[id],[rolledBack]);throw Error('rollback fixture');}),/rollback fixture/);
    assert.equal(row(f,id).state,'pending');assert.equal(f.store.one('SELECT id FROM outbox WHERE id=?',rolledBack),undefined);
    f.store.tx(()=>{const out=f.report(task);f.obligations.bindOutputs(task,[id],[out]);f.store.run("UPDATE outbox SET state='sent' WHERE id=?",out);f.obligations.settle();});
    assert.equal(row(f,id).state,'settled');
  }finally{f.store.close();}
});

test('bounded partial context and changed owner bindings cannot silently broaden or transfer an obligation',()=>{
  const f=fixture();try{
    const task=f.task(),input=f.notice(task,{event:{text:'Review detail '.repeat(1100)}});f.obligations.accept(task,input);
    const projected=f.obligations.pending(task)[0];assert.equal(projected.text.length,12000);assert.equal(projected.partial,true);
    f.settings.owner='ou_replacement';assert.throws(()=>f.obligations.pending(task),/绑定/);
    assert.throws(()=>f.obligations.bindOutputs(task,[input.event.id],[f.report(task)]),/绑定/);
    assert.equal(f.store.task(task.id).owner,config.owner);assert.equal(row(f,input.event.id).state,'pending');
  }finally{f.store.close();}
});
