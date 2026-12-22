import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const c={appId:'cli_test',chatId:'oc_test',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
function fixture(t){
  const s=new Store(':memory:'),service=new Service(s,{},c);
  t.after(async()=>{service.disable();await service.reactions.stop();s.close();});
  const task=s.createTask({title:'已授权文档评论',project:c.project,runtime:c.runtime,owner:c.owner});
  s.run("UPDATE tasks SET state='failed',session='original-session' WHERE id=?",task.id);
  s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_original',task.id);
  const original=s.queue(task.id,'conversation',{event:{sender:c.owner,senderType:'user',text:'原指令'}});
  s.run("UPDATE jobs SET state='failed' WHERE id=?",original);
  service.progress.start(s.one('SELECT * FROM jobs WHERE id=?',original));
  service.progress.recordExecutor(original,{pid:123456789,state:'closed'});
  return {s,service,task,original};
}

test('a new local owner instruction resumes a failed topic once without replaying the rejected job',t=>{
  const {s,service,task,original}=fixture(t);
  const stale=s.queue(task.id,'conversation',{event:{sender:c.owner,senderType:'user',text:'旧计划'}});
  const callback=s.queue(task.id,'conversation',{event:{sender:'ou_peer',senderType:'app'},consultationResult:{message:'om_result'}});
  const notice=s.queue(task.id,'conversation',{event:{sender:'ou_peer',senderType:'app'},notice:true});
  const request={task:task.id,requestId:'safe-comments',request:'核对已有评论，只补不含敏感细节的新意见'};
  const result=service.conversations.localFollow(request);
  assert.equal(result.state,'ready');assert.equal(result.root,'om_original');assert.equal(s.task(task.id).session,'original-session');
  assert.equal(s.one('SELECT state FROM jobs WHERE id=?',original).state,'failed');
  assert.equal(s.one('SELECT state FROM jobs WHERE id=?',stale).state,'cancelled');
  assert.equal(s.one('SELECT state FROM jobs WHERE id=?',callback).state,'pending');
  assert.equal(s.one('SELECT state FROM jobs WHERE id=?',notice).state,'pending');
  const queued=s.all("SELECT input FROM jobs WHERE json_extract(input,'$.event.id')='local:safe-comments'");assert.equal(queued.length,1);
  const input=JSON.parse(queued[0].input);assert.equal(input.event.senderType,'local');assert.equal(input.event.sender,c.owner);
  assert.equal(input.replyRoot,'om_original');assert.equal(input.continuationOf,undefined);
  service.conversations.localFollow(request);
  assert.equal(s.all("SELECT id FROM jobs WHERE json_extract(input,'$.event.id')='local:safe-comments'").length,1);
  assert.throws(()=>service.conversations.localFollow({...request,request:'改用不同内容'}),/已用于其他内容/);
});

test('local follow-up cannot revive protected or differently owned tasks',t=>{
  for(const state of ['paused','cancelled','uncertain','waiting_approval']){
    const {s,service,task}=fixture(t);s.run('UPDATE tasks SET state=? WHERE id=?',state,task.id);
    assert.throws(()=>service.conversations.localFollow({task:task.id,requestId:'new',request:'新的本人指令'}));
    assert.equal(s.task(task.id).state,state);assert.equal(s.one("SELECT count(*) n FROM jobs WHERE state='pending'").n,0);
  }
  const {s,service,task}=fixture(t);s.run("UPDATE tasks SET owner='ou_former' WHERE id=?",task.id);
  assert.throws(()=>service.conversations.localFollow({task:task.id,requestId:'new',request:'新的本人指令'}),/本人绑定/);
});

test('failed local topics wait for the original executor to close',t=>{
  for(const mode of ['running-job','uncertain-job','exiting-executor','missing-exit-evidence']){
    const {s,service,task,original}=fixture(t);
    if(mode==='exiting-executor'){
      service.progress.start(s.one('SELECT * FROM jobs WHERE id=?',original));
      service.progress.recordExecutor(original,{pid:process.pid,state:'running'});
    }else if(mode==='missing-exit-evidence')s.run('UPDATE jobs SET progress=NULL WHERE id=?',original);
    else s.run('UPDATE jobs SET state=? WHERE id=?',mode==='running-job'?'running':'uncertain',original);
    assert.throws(()=>service.conversations.localFollow({task:task.id,requestId:'new',request:'新的本人指令'}),/执行器/);
    assert.equal(s.task(task.id).state,'failed');
  }
});
