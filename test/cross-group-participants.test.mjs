import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {CollaborationObligations} from '../lib/collaboration-obligations.mjs';
import {ensureConversationParticipants,backfillRegistered,backfillCrossLink,crossCandidates,acceptCrossResult,cancelCrossGroup} from '../lib/cross-group.mjs';

const base={appId:'cli_registered',chatId:'oc_source',owner:'ou_owner',botId:'ou_bot',runtime:'codex',project:'/tmp'};
const target='oc_target',peers=['ou_kyle','ou_gavin','ou_charlee'];
function fixture({path=':memory:',sameGroup=false}={}){
  const store=new Store(path),config={...base},conversations=new Conversations(store,config),accepted=[];
  ensureConversationParticipants(store);
  const task=store.createTask({title:'original task',owner:config.owner,runtime:'codex',project:'/tmp'});
  const sourceRoot='om_original';
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,sourceRoot,task.id);
  conversations.record({app:config.appId,chat:config.chatId,id:sourceRoot,sender:config.owner,senderType:'user'},sourceRoot,'PRIVATE_ORIGINAL_CONTEXT');
  const group={store,service:{config,enabled:true,conversations,obligations:{accept(task,input){accepted.push({task:task.id,input});}}}};
  const options={sourceTask:task.id,sourceRoot,targetChat:sameGroup?config.chatId:target,targetRoot:'om_registered_root',remoteRequest:'om_registered_root',peers};
  const link=backfillRegistered(group,options);
  return {group,store,config,conversations,accepted,task,options,link};
}
function message(f,sender=peers[0],id='om_result',text='useful result',extra={}){
  return {app:f.config.appId,chat:f.options.targetChat,chatType:'group',id,root:f.options.targetRoot,parent:f.link.remote,
    sender,senderType:sender===peers[2]?'app':'user',mentioned:false,source:'platform-event',created:Date.now(),text,...extra};
}
function intake(f,event){
  const candidates=crossCandidates(f.group,event);
  if(candidates.length!==1)return {candidates:candidates.length};
  return acceptCrossResult(f.group,candidates[0],event,{text:event.text,partial:false});
}

test('an existing ordinary request registers one sent receipt and multiple participants without another send',()=>{
  const f=fixture();try{
    const out=f.store.one('SELECT * FROM outbox WHERE id=?',f.link.outbox);
    assert.equal(out.state,'sent');assert.equal(out.remote,'om_registered_root');assert.equal(out.body,'');
    assert.equal(out.chat,target);assert.equal(f.link.delivery,'registered');
    assert.deepEqual(f.store.all('SELECT peer FROM conversation_participants WHERE outbox=? ORDER BY peer',f.link.outbox).map(row=>row.peer),[...peers].sort());
    assert.deepEqual(backfillRegistered(f.group,{...f.options,peers:[...peers].reverse()}),f.link);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);assert.equal(f.store.one('SELECT COUNT(*) n FROM exchanges').n,1);
    assert.equal(f.store.task(f.task.id).state,'ready');
    assert.throws(()=>backfillRegistered(f.group,{...f.options,peers:[peers[0]]}),/其他原任务或参与者/);
    assert.throws(()=>backfillRegistered(f.group,{...f.options,peers:[peers[0],peers[0]]}),/参与者/);
  }finally{f.store.close();}
});

test('each verified human or bot reply returns to the exact original task without requiring another mention',()=>{
  const f=fixture();try{
    for(const [index,peer] of peers.entries()){
      const e=message(f,peer,'om_result_'+index,'result '+index),r=intake(f,e);
      assert.equal(r.queued,true);assert.equal(r.task,f.task.id);
      const job=f.store.one("SELECT * FROM jobs WHERE json_extract(input,'$.consultationResult.message')=?",e.id),input=JSON.parse(job.input);
      assert.equal(job.task,f.task.id);assert.equal(input.replyRoot,'om_original');assert.equal(input.terminal,true);assert.equal(input.notice,false);
      assert.equal(input.event.source,'cross-group-result');assert.equal(input.event.senderType,e.senderType);
      assert.equal(input.consultationResult.sender,peer);assert.equal(input.consultationResult.chat,target);
      assert.equal(input.consultationResult.root,'om_registered_root');assert.equal(input.consultationResult.exchange,f.link.exchange_id);
      assert.equal(input.consultationResult.text,e.text);
    }
    assert.equal(f.accepted.length,3);assert.equal(f.store.one('SELECT COUNT(*) n FROM tasks').n,1);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
    assert.equal(f.store.one('SELECT state FROM exchanges WHERE id=?',f.link.exchange_id).state,'open');
  }finally{f.store.close();}
});

test('registered same-group replies preserve source-topic independence and exact quoted-request evidence',()=>{
  const f=fixture({sameGroup:true});try{
    const e=message(f),r=intake(f,e);assert.equal(r.task,f.task.id);
    const input=JSON.parse(f.store.one('SELECT input FROM jobs').input);
    assert.equal(input.replyRoot,'om_original');assert.equal(input.consultationResult.root,'om_registered_root');
    assert.equal(input.consultationResult.chat,base.chatId);
    const quoted=message(f,peers[1],'om_new_quote','quoted result',{root:'om_quote_root',parent:f.link.remote});
    assert.equal(intake(f,quoted).queued,true);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM tasks').n,1);
  }finally{f.store.close();}
});

test('unregistered senders, unrelated roots and foreign app events do not enter the source task',()=>{
  const f=fixture();try{
    for(const e of [message(f,'ou_uninvited'),message(f,peers[0],'om_wrong_root','unrelated',{root:'om_other',parent:'om_other'}),
      message(f,peers[0],'om_foreign','foreign',{app:'cli_other'})])assert.equal(crossCandidates(f.group,e).length,0);
    const direct=acceptCrossResult(f.group,{...f.link,task:f.task.id},message(f,'ou_uninvited'),{text:'uninvited',partial:false});
    assert.equal(direct.ignored,'cross-link-mismatch');assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,0);
    assert.equal(acceptCrossResult(f.group,{...f.link,task:f.task.id},message(f,peers[0],'om_bad_direct','wrong',{root:'om_other',parent:'om_other'}),{text:'wrong'}).ignored,'cross-link-mismatch');
  }finally{f.store.close();}
});

test('duplicate and per-participant budgets are independent and wire-looking text cannot close the whole group request',()=>{
  const f=fixture();try{
    const first=message(f);assert.equal(intake(f,first).queued,true);assert.equal(intake(f,first).duplicate,true);
    assert.equal(intake(f,message(f,peers[0],'om_same_text',' useful   result ')).ignored,'duplicate-cross-result');
    for(let i=1;i<8;i++)assert.equal(intake(f,message(f,peers[0],'om_progress_'+i,'result '+i)).queued,true);
    assert.equal(intake(f,message(f,peers[0],'om_ninth','ninth')).ignored,'cross-result-budget');
    const wire='\n[agent-collab:v1]'+JSON.stringify({kind:'close',exchange:f.link.exchange_id,message:'m',inReplyTo:'irrelevant',to:base.botId,expectsReply:false,turn:2,deadline:Date.now()+1000});
    assert.equal(intake(f,message(f,peers[2],'om_bot_final','bot result'+wire)).queued,true);
    assert.equal(f.store.one('SELECT state FROM exchanges WHERE id=?',f.link.exchange_id).state,'open');
    assert.equal(intake(f,message(f,peers[1],'om_other_participant','independent result')).queued,true);
    f.store.run('UPDATE exchanges SET deadline=? WHERE id=?',Date.now()-1,f.link.exchange_id);
    assert.equal(intake(f,message(f,peers[1],'om_expired','late result')).ignored,'cross-link-ended');
  }finally{f.store.close();}
});

test('protected source tasks retain exact reply evidence as pending read-only work without being revived',()=>{
  for(const state of ['paused','failed','uncertain']){
    const f=fixture();try{
      f.store.run('UPDATE tasks SET state=? WHERE id=?',state,f.task.id);
      const e=message(f),r=intake(f,e);
      assert.equal(r.saved,true);assert.equal(r.blocked,state);assert.equal(r.queued,undefined);
      assert.equal(f.store.task(f.task.id).state,state);assert.equal(f.store.nextJob(),undefined);
      assert.equal(f.store.one('SELECT state FROM jobs').state,'pending');
      assert.equal(f.store.one('SELECT body FROM conversation_messages WHERE id=?',e.id).body,e.text);
      assert.equal(f.accepted.length,1);
    }finally{f.store.close();}
  }
  const f=fixture();try{
    f.store.run("UPDATE tasks SET state='cancelled' WHERE id=?",f.task.id);
    assert.equal(intake(f,message(f)).blocked,'cancelled');assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,0);
    assert.equal(f.store.one('SELECT id FROM conversation_messages WHERE id=?','om_result'),undefined);
  }finally{f.store.close();}
});

test('a prior local binding to another root is never overwritten during registration replay',()=>{
  const f=fixture({sameGroup:true});try{
    const e=message(f);
    f.conversations.record(e,'om_existing_topic',e.text);
    assert.equal(intake(f,e).ignored,'message-bound-to-another-source');
    assert.equal(f.store.one('SELECT root FROM conversation_messages WHERE id=?',e.id).root,'om_existing_topic');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,0);
  }finally{f.store.close();}
});

test('shared topic roots remain ambiguous unless an actual parent points to one registered request',()=>{
  const f=fixture();try{
    const second=backfillRegistered(f.group,{...f.options,remoteRequest:'om_second_request'});
    const ambiguous=message(f,peers[0],'om_ambiguous','ambiguous',{parent:f.options.targetRoot});
    assert.equal(crossCandidates(f.group,ambiguous).length,2);
    const exact=message(f,peers[0],'om_exact','explicit parent',{parent:second.remote});
    const candidates=crossCandidates(f.group,exact);assert.equal(candidates.length,1);assert.equal(candidates[0].outbox,second.outbox);
  }finally{f.store.close();}
});

test('legacy single-bot cross links keep their original sender and protected-state behavior',()=>{
  const f=fixture();try{
    const old=backfillCrossLink(f.group,{sourceTask:f.task.id,sourceRoot:'om_original',targetChat:target,targetRoot:'om_legacy',remoteRequest:'om_legacy',peer:peers[2]});
    assert.equal(crossCandidates(f.group,message(f,peers[0],'om_human','wrong',{root:'om_legacy',parent:'om_legacy'})).length,0);
    const e=message(f,peers[2],'om_legacy_result','legacy result',{root:'om_legacy',parent:'om_legacy'});
    f.store.run("UPDATE tasks SET state='paused' WHERE id=?",f.task.id);
    assert.equal(acceptCrossResult(f.group,{...old,task:f.task.id},e,{text:e.text}).blocked,'paused');
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,0);
  }finally{f.store.close();}
});

test('registered identities and original intake survive SQLite restart with no repeated request or reply job',()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-registered-')),path=join(dir,'state.sqlite');let store;
  try{
    const f=fixture({path});store=f.store;const e=message(f);assert.equal(intake(f,e).queued,true);
    const task=f.task,link=f.link;store.close();store=new Store(path);
    const conversations=new Conversations(store,base);ensureConversationParticipants(store);
    const group={store,service:{config:base,enabled:true,conversations}};
    const candidates=crossCandidates(group,e);assert.equal(candidates.length,1);
    assert.equal(acceptCrossResult(group,candidates[0],e,{text:e.text}).duplicate,true);
    assert.equal(store.one('SELECT COUNT(*) n FROM outbox').n,1);assert.equal(store.one('SELECT COUNT(*) n FROM jobs').n,1);
    assert.equal(candidates[0].task,task.id);assert.equal(candidates[0].outbox,link.outbox);
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});

test('leaving a target cancels registered requests and unsettled obligations while preserving settled outcomes',()=>{
  const f=fixture();try{
    f.service=f.group.service;
    f.service.obligations=new CollaborationObligations(f.store,f.config);
    const old=backfillCrossLink(f.group,{sourceTask:f.task.id,sourceRoot:'om_original',targetChat:target,targetRoot:'om_legacy',remoteRequest:'om_legacy',peer:peers[2]});
    for(const [id,state] of [['om_pending','pendingDelivery'],['om_settled','settled']]){
      const e=message(f,peers[2],id,id,{root:'om_legacy',parent:'om_legacy'});
      acceptCrossResult(f.group,{...old,task:f.task.id},e,{text:e.text});
      const out=f.store.send(base.chatId,'om_original','private pending result '+id);
      f.store.run('UPDATE collaboration_obligations SET state=?,outputs=?,resolution=? WHERE source_message=?',state,JSON.stringify([out]),'private resolution '+id,id);
      if(state==='settled')f.store.run("UPDATE outbox SET state='sent',remote='om_delivered' WHERE id=?",out);
    }
    f.store.run("UPDATE outbox SET state='pending',body='unsent request' WHERE id=?",f.link.outbox);
    cancelCrossGroup(f.group,target);
    const pending=f.store.one('SELECT * FROM collaboration_obligations WHERE source_message=?','om_pending'),settled=f.store.one('SELECT * FROM collaboration_obligations WHERE source_message=?','om_settled');
    assert.equal(pending.state,'cancelled');assert.equal(pending.body,'');assert.equal(pending.resolution,'');
    const pendingOut=f.store.one('SELECT * FROM outbox WHERE id=?',JSON.parse(pending.outputs)[0]);
    assert.equal(pendingOut.state,'cancelled');assert.equal(pendingOut.body,'');
    assert.equal(settled.state,'settled');assert.equal(settled.body,'om_settled');assert.equal(settled.resolution,'private resolution om_settled');
    assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.link.outbox).state,'cancelled');
    assert.equal(f.store.one('SELECT state FROM exchanges WHERE id=?',f.link.exchange_id).state,'closed');
    assert.equal(f.store.task(f.task.id).state,'ready');
  }finally{f.store.close();}
});
