import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {TaskIsolation} from '../lib/task-isolation.mjs';
import {ensureConversationParticipants} from '../lib/cross-group.mjs';
import {GroupRegistry} from '../lib/group-registry.mjs';
import {reassignByOwner} from '../lib/reassignment-entry.mjs';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'reassignment-entry-'));
  const config={appId:'cli_app',chatId:'oc_origin',chatIds:['oc_origin','oc_team'],chatType:'group',
    owner:'ou_owner',botId:'ou_bot',project:'/tmp',runtime:'codex'};
  const registry=new GroupRegistry(root,config);registry.set('oc_team',{status:'active',since:1});
  const s=new Store(join(root,'state.sqlite')),conv=new Conversations(s,config),isolation=new TaskIsolation(s,config);
  ensureConversationParticipants(s);
  const source=s.createTask({title:'source',project:config.project,runtime:'codex',owner:config.owner});
  const target=s.createTask({title:'target',project:config.project,runtime:'codex',owner:config.owner});
  target.session='target-session';s.run('UPDATE tasks SET session=? WHERE id=?',target.session,target.id);
  const a='https://github.com/example/repo/pull/121',b='https://github.com/example/repo/pull/124';
  for(const [task,topic,subject] of [[source,'om_original',a],[target,'om_target',b]]){
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',config.appId,config.chatId,topic,task.id);
    s.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task.id,JSON.stringify({subject,message:topic}));
  }
  const now=Date.now(),peer='ou_peer',text='PR #124 独立评审：'+b+'，发现两项风险。';
  const event={app:config.appId,chat:'oc_team',id:'om_feedback',root:'om_wrong',parent:'om_wrong',created:now-1000,sender:peer,senderType:'app',chatType:'group'};
  isolation.quarantine(source,{root:'om_original',target_root:'om_wrong'},event,{text,partial:false},{notify:false});
  const out=s.send('oc_team',null,'original invitation');s.run("UPDATE outbox SET state='sent',remote='om_invite' WHERE id=?",out);
  s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',config.appId,config.chatId,'om_target','ex_target',peer,'open','request',null,1,now+600000,'hash');
  s.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
    VALUES(?,?,?,?,?,?,'registered',?,?,?)`,config.appId,out,config.chatId,'om_target','ex_target',peer,'om_invite','oc_team','om_invite');
  s.run('INSERT INTO conversation_participants VALUES(?,?)',out,peer);
  const raw=new Map([
    ['om_feedback',{message_id:'om_feedback',chat_id:'oc_team',root_id:'om_wrong',parent_id:'om_wrong',create_time:String(now-1000),
      msg_type:'text',sender:{sender_type:'app',open_bot_id:peer,id:'cli_peer'},body:{content:JSON.stringify({text})}}],
    ['om_invite',{message_id:'om_invite',chat_id:'oc_team',create_time:String(now-2000),msg_type:'text',
      sender:{sender_type:'app',open_bot_id:config.botId,id:config.appId},mentions:[{id:peer}],body:{content:JSON.stringify({text:'PR #124 '+b+' 请评审'})}}],
  ]);
  s.close();t.after(()=>rmSync(root,{recursive:true,force:true}));
  return {root,config,source,target,raw,transport:{getMessage:async id=>structuredClone(raw.get(id)),
    topicContext:async()=>({available:true,partial:false,items:[{id:'om_invite'}]})}};
}

test('owner entry verifies both platform messages, queues once and retains source provenance',async t=>{
  const f=fixture(t),args={root:f.root,config:f.config,transport:f.transport,message:'om_feedback',targetTask:f.target.id,requestId:'owner-request'};
  const first=await reassignByOwner(args);assert.equal(first.queued,true);assert.equal(first.duplicate,false);
  const second=await reassignByOwner(args);assert.equal(second.duplicate,true);assert.equal(second.job,first.job);
  const store=new Store(join(f.root,'state.sqlite'),{readOnly:true});
  try{
    assert.equal(store.all('SELECT * FROM task_result_quarantine').length,1);
    assert.equal(store.all('SELECT * FROM jobs WHERE task=?',f.target.id).length,1);
    const input=JSON.parse(store.one('SELECT input FROM jobs WHERE id=?',first.job).input);
    assert.equal(input.consultationResult.root,'om_wrong');
    assert.equal(store.all('SELECT * FROM outbox').length,1,'original invitation only');
  }finally{store.close();}
});

test('owner entry refuses an edited source before queueing anything',async t=>{
  const f=fixture(t);f.raw.get('om_feedback').body.content=JSON.stringify({text:'changed'});
  await assert.rejects(reassignByOwner({root:f.root,config:f.config,transport:f.transport,message:'om_feedback',targetTask:f.target.id,requestId:'owner-request'}));
  const store=new Store(join(f.root,'state.sqlite'),{readOnly:true});
  try{assert.equal(store.all('SELECT * FROM jobs WHERE task=?',f.target.id).length,0);}finally{store.close();}
});

test('an existing identical reply or incomplete target history never triggers a second intake',async t=>{
  const f=fixture(t),args={root:f.root,config:f.config,transport:f.transport,message:'om_feedback',targetTask:f.target.id,requestId:'owner-request'};
  const source=f.raw.get('om_feedback');
  f.raw.set('om_existing',{...structuredClone(source),message_id:'om_existing',root_id:'om_invite',parent_id:'om_invite'});
  f.transport.topicContext=async()=>({available:true,partial:false,items:[{id:'om_invite'},
    {id:'om_existing',sender:{sender_type:'app',open_bot_id:'ou_peer'}}]});
  await assert.rejects(reassignByOwner(args),/已有相同/);
  f.transport.topicContext=async()=>({available:true,partial:true,items:[{id:'om_invite'}]});
  await assert.rejects(reassignByOwner(args),/历史不完整/);
  const store=new Store(join(f.root,'state.sqlite'),{readOnly:true});
  try{assert.equal(store.all('SELECT * FROM jobs WHERE task=?',f.target.id).length,0);}finally{store.close();}
});

test('a later consultation cannot steal an earlier result from its original request',async t=>{
  const f=fixture(t),s=new Store(join(f.root,'state.sqlite'));
  const out=s.send('oc_team',null,'follow-up invitation');s.run("UPDATE outbox SET state='sent',remote='om_later' WHERE id=?",out);
  s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',f.config.appId,f.config.chatId,'om_target','ex_later','ou_peer','open','request',null,1,Date.now()+600000,'hash');
  s.run(`INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root)
    VALUES(?,?,?,?,?,?,'registered',?,?,?)`,f.config.appId,out,f.config.chatId,'om_target','ex_later','ou_peer','om_later','oc_team','om_later');
  s.run('INSERT INTO conversation_participants VALUES(?,?)',out,'ou_peer');s.close();
  const invitation=structuredClone(f.raw.get('om_invite'));
  invitation.message_id='om_later';invitation.create_time=String(Number(f.raw.get('om_feedback').create_time)+1);
  f.raw.set('om_later',invitation);
  const result=await reassignByOwner({root:f.root,config:f.config,transport:f.transport,message:'om_feedback',targetTask:f.target.id,requestId:'owner-request'});
  const db=new Store(join(f.root,'state.sqlite'),{readOnly:true});
  try{assert.equal(db.one('SELECT target_remote_root FROM cross_result_reassignments WHERE job=?',result.job).target_remote_root,'om_invite');}
  finally{db.close();}
});
