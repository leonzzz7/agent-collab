import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {TaskProgress} from '../lib/task-progress.mjs';
import {ReactionFeedback} from '../lib/reaction-feedback.mjs';
import {Conversations} from '../lib/conversations.mjs';

const config={appId:'cli_progress',chatId:'oc_group',owner:'ou_owner',botId:'ou_bot',project:'/tmp',runtime:'codex'};
const checkpoint={status:'continue',summary:'阶段一已核验',completed:[{step:'阶段一',evidence:'实际核验通过'}],remaining:['完成阶段二'],uncertain:[]};
function fixture(c={}){
  const cfg={...config,...c},store=new Store(':memory:'),progress=new TaskProgress(store,cfg),conversations=new Conversations(store,cfg);
  const task=store.createTask({title:'分阶段工作',project:'/tmp',runtime:'codex',owner:cfg.owner});
  const input={event:{app:cfg.appId,chat:cfg.chatId,id:'om_request',sender:cfg.owner,senderType:'user',text:'original',mentioned:true},replyRoot:'om_request'};
  const id=store.queue(task.id,'conversation',input);progress.start({id});
  store.run('INSERT INTO conversations VALUES(?,?,?,?)',cfg.appId,cfg.chatId,input.replyRoot,task.id);
  const own=new Map(),removed=[],added=[];let serial=0;
  const transport={
    async ownReactions(message,emoji){return [...(own.get(message+':'+emoji)||[])];},
    async addReaction(message,emoji){const id='reaction-'+(++serial);own.set(message+':'+emoji,[...(own.get(message+':'+emoji)||[]),id]);added.push({message,emoji,id});return id;},
    async removeReaction(message,id){removed.push({message,id});for(const [key,ids]of own)if(key.startsWith(message+':'))own.set(key,ids.filter(x=>x!==id));}
  };
  const reactions=new ReactionFeedback(store,transport);
  return {store,progress,conversations,task,input,id,cfg,reactions,own,removed,added};
}
async function close(f){await f.reactions.stop();f.store.close();}
function running(f,id=f.id){f.store.run("UPDATE jobs SET state='running' WHERE id=?",id);return f.store.one('SELECT * FROM jobs WHERE id=?',id);}
function continuation(f,job=running(f)){
  return f.store.tx(()=>{
    const next=f.progress.queue(job,'execute',checkpoint);assert.ok(next);
    f.store.run("UPDATE jobs SET state='done' WHERE id=?",job.id);
    return next;
  });
}

test('new owner user or local input cancels only queued internal continuations of the same task',()=>{
  for(const senderType of ['user','local']){
    const f=fixture();
    try{
      running(f);
      const phase=f.store.queue(f.task.id,'conversation',{...f.input,continuationOf:f.id});
      const active=f.store.queue(f.task.id,'conversation',{...f.input,continuationOf:'another-phase'});running(f,active);
      const original=f.store.queue(f.task.id,'conversation',{...f.input,event:{...f.input.event,id:'om_other',sender:'ou_peer'}});
      const otherTask=f.store.createTask({title:'other',project:'/tmp',runtime:'codex',owner:f.cfg.owner});
      const otherPhase=f.store.queue(otherTask.id,'conversation',{...f.input,continuationOf:'other-run'});
      const fresh=f.store.queue(f.task.id,'conversation',{...f.input,event:{...f.input.event,id:'om_new_'+senderType,senderType}});
      assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'cancelled');
      for(const id of [f.id,active])assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'running');
      for(const id of [original,otherPhase,fresh])assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'pending');
      assert.equal(f.store.task(f.task.id).state,'ready');
    }finally{f.store.close();}
  }
});

test('bots, other users and another internal phase cannot supersede queued owner work',()=>{
  const f=fixture();
  try{
    const phase=f.store.queue(f.task.id,'conversation',{...f.input,continuationOf:f.id});
    for(const event of [
      {...f.input.event,id:'om_bot',senderType:'app'},
      {...f.input.event,id:'om_other_user',sender:'ou_peer'},
      {...f.input.event,id:'om_other_local',sender:'ou_peer',senderType:'local'},
    ])f.store.queue(f.task.id,'conversation',{...f.input,event});
    f.store.queue(f.task.id,'conversation',{...f.input,continuationOf:phase});
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',phase).state,'pending');
    assert.equal(f.store.all("SELECT * FROM jobs WHERE state='cancelled'").length,0);
  }finally{f.store.close();}
});

test('original message reactions remain through pending and running continuation phases, then clear',async()=>{
  const f=fixture();
  try{
    const job=running(f);await f.reactions.flush();
    assert.deepEqual(f.added.map(x=>x.emoji),['OK','OnIt']);
    const next=continuation(f,job);
    assert.equal(f.store.all('SELECT * FROM job_reactions').length,1);
    assert.equal(f.reactions.phase(f.id),'queued');await f.reactions.flush();assert.equal(f.removed.length,0);
    running(f,next);assert.equal(f.reactions.phase(f.id),'running');await f.reactions.flush();
    assert.equal(f.added.length,2);assert.equal(f.removed.length,0);
    f.store.run("UPDATE jobs SET state='done' WHERE id=?",next);
    assert.equal(f.reactions.phase(f.id),'finished');await f.reactions.flush();
    assert.equal(f.removed.length,2);assert.equal(f.store.one('SELECT settled FROM job_reactions WHERE job=?',f.id).settled,1);
  }finally{await close(f);}
});

test('protected task states clear reactions despite a still pending phase',async()=>{
  for(const state of ['waiting_approval','paused','cancelled','failed','uncertain']){
    const f=fixture();
    try{
      running(f);await f.reactions.flush();continuation(f);
      f.store.run('UPDATE tasks SET state=? WHERE id=?',state,f.task.id);
      assert.equal(f.reactions.phase(f.id),'finished');await f.reactions.flush();
      assert.equal(f.removed.length,2);assert.equal(f.store.one('SELECT settled FROM job_reactions WHERE job=?',f.id).settled,1);
    }finally{await close(f);}
  }
});

test('a completed blocked phase clears reactions without treating its checkpoint as active execution',async()=>{
  const f=fixture();
  try{
    running(f);await f.reactions.flush();const next=continuation(f);
    f.progress.saveCheckpoint(next,{...checkpoint,status:'blocked',summary:'缺少外部条件'});
    f.store.run("UPDATE jobs SET state='done' WHERE id=?",next);
    assert.equal(f.reactions.phase(f.id),'finished');await f.reactions.flush();assert.equal(f.removed.length,2);
  }finally{await close(f);}
});

test('legacy jobs retain their prior reaction behavior before and after progress migration',async()=>{
  const store=new Store(':memory:'),task=store.createTask({title:'legacy',project:'/tmp',runtime:'codex',owner:config.owner});
  const id=store.queue(task.id,'conversation',{event:{id:'om_legacy',senderType:'user',sender:config.owner}});
  const reactions=new ReactionFeedback(store,{});
  try{
    assert.equal(reactions.phase(id),'queued');store.run("UPDATE jobs SET state='running' WHERE id=?",id);assert.equal(reactions.phase(id),'running');
    new TaskProgress(store,config);assert.equal(reactions.phase(id),'running');
    store.run('UPDATE jobs SET progress=? WHERE id=?','invalid JSON',id);assert.equal(reactions.phase(id),'running');
    store.run("UPDATE jobs SET state='done' WHERE id=?",id);assert.equal(reactions.phase(id),'finished');
  }finally{await reactions.stop();store.close();}
});

test('separate group stores isolate progress, result delivery and processing reactions',async()=>{
  const a=fixture({chatId:'oc_a'}),b=fixture({chatId:'oc_b'});
  try{
    running(a);running(b);await a.reactions.flush();await b.reactions.flush();
    const next=continuation(a);running(a,next);
    b.store.run("UPDATE jobs SET state='done' WHERE id=?",b.id);await b.reactions.flush();
    assert.equal(a.reactions.phase(a.id),'running');assert.equal(a.removed.length,0);assert.equal(b.removed.length,2);
    assert.equal(a.conversations.localStatus(a.task.id).executionProgress.phase,1);
    assert.equal(b.conversations.localStatus(b.task.id).executionProgress.phase,0);
    assert.throws(()=>b.conversations.localStatus(a.task.id),/未知任务/);
    const out=a.store.send(a.cfg.chatId,'om_request','a result');a.progress.recordOutputs(next,[out]);
    assert.equal(a.conversations.localStatus(a.task.id).resultDelivery.length,1);
    assert.equal(b.conversations.localStatus(b.task.id).resultDelivery.length,0);
  }finally{await close(a);await close(b);}
});

test('local status projects execution and all phase deliveries without exposing private candidates or implying delivery',()=>{
  const f=fixture();
  try{
    running(f);f.progress.saveCheckpoint(f.id,checkpoint);
    f.progress.recordTrace(f.id,{steps:[{label:'执行命令',status:'completed',exitCode:0}],stepCount:1});
    f.progress.recordFinal(f.id,{session:'NATIVE_SESSION_PRIVATE',text:'CANDIDATE_BODY_PRIVATE',presentation:{raw:'PRIVATE_PRESENTATION'}});
    const first=f.store.send(f.cfg.chatId,'om_request','ORIGINAL_BODY_PRIVATE');f.progress.recordOutputs(f.id,[first]);
    const next=continuation(f);f.progress.saveCheckpoint(next,{...checkpoint,status:'complete',summary:'全部业务操作已完成',remaining:[]});
    const final=f.store.send(f.cfg.chatId,'om_request','FINAL_BODY_PRIVATE');f.progress.recordOutputs(next,[final]);
    f.store.run("UPDATE jobs SET state='done' WHERE id=?",next);f.store.run("UPDATE tasks SET state='done' WHERE id=?",f.task.id);
    const status=f.conversations.localStatus(f.task.id);
    assert.equal(status.state,'done');assert.equal(status.executionProgress.phase,1);
    assert.equal(status.executionProgress.checkpoint.status,'complete');
    assert.deepEqual(new Set(status.executionProgress.deliveryIds),new Set([first,final]));
    assert.equal(status.resultDelivery.length,2);assert.ok(status.resultDelivery.every(x=>x.state==='pending'&&x.remote===null));
    const serialized=JSON.stringify(status);
    for(const secret of ['NATIVE_SESSION_PRIVATE','CANDIDATE_BODY_PRIVATE','PRIVATE_PRESENTATION','ORIGINAL_BODY_PRIVATE','FINAL_BODY_PRIVATE','trace','evidence','exitCode'])assert.ok(!serialized.includes(secret));
    f.store.run("UPDATE outbox SET state='failed' WHERE id=?",final);
    assert.equal(f.conversations.localStatus(f.task.id).resultDelivery.find(x=>x.id===final).state,'failed');
    assert.equal(f.store.all('SELECT * FROM jobs').length,2);
  }finally{f.store.close();}
});

test('local follow authorization and paused-task protection remain unchanged',()=>{
  const f=fixture();
  try{
    f.store.run("UPDATE tasks SET state='paused' WHERE id=?",f.task.id);
    assert.throws(()=>f.conversations.localFollow({task:f.task.id,requestId:'new',request:'new request'}),/已暂停/);
    assert.equal(f.store.all('SELECT * FROM jobs').length,1);
  }finally{f.store.close();}
});

test('a new unstarted request does not present the previous run as its execution progress',()=>{
  const f=fixture();
  try{
    f.progress.saveCheckpoint(f.id,{...checkpoint,status:'complete',remaining:[]});
    const out=f.store.send(f.cfg.chatId,'om_request','previous result');f.progress.recordOutputs(f.id,[out]);
    f.store.run("UPDATE jobs SET state='done' WHERE id=?",f.id);
    f.store.queue(f.task.id,'conversation',{...f.input,event:{...f.input.event,id:'om_new_request'}});
    const status=f.conversations.localStatus(f.task.id);
    assert.equal(status.executionProgress,null);assert.equal(status.resultDelivery[0].state,'pending');
  }finally{f.store.close();}
});
