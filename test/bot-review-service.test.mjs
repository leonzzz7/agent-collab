import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service as Bridge} from '../lib/service.mjs';

class Service extends Bridge {
  openReviewTools(){
    return {repo:'example/project',call:async(name,{number})=>{
      assert.equal(name,'project_pr');
      return {number,base:'a'.repeat(40),head:'b'.repeat(40)};
    }};
  }
}

const c={appId:'cli_test',chatId:'oc_group',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
const event=text=>({app:c.appId,chat:c.chatId,chatType:'group',id:'om_review',root:'om_topic',sender:'ou_peer',senderType:'app',text,mentioned:true,created:Date.now(),source:'platform-event'});

test('bot review is isolated from owner history and cannot replace the owner session',async()=>{
  const s=new Store(':memory:'),sent=[];let optionsSeen;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async(task,kind,prompt,options)=>{
    optionsSeen=options;
    assert.ok(prompt.includes('PR #50'));assert.ok(!prompt.includes('PRIVATE_OLD_CONTEXT'));
    options.onSession('ephemeral-review-session');
    return {session:'ephemeral-review-session',text:JSON.stringify({reply:'只读评审结论',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const task=s.createTask({title:'owner task',project:c.project,runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    s.run('INSERT INTO conversation_messages VALUES(?,?,?,?,?,?,?,?)',c.appId,c.chatId,'om_private_old','om_topic',c.owner,'user','PRIVATE_OLD_CONTEXT',Date.now());
    s.run('UPDATE tasks SET session=? WHERE id=?','owner-session',task.id);
    assert.equal(svc.receive(event('请 review PR #50')).task,task.id);
    await svc.tick();await svc.flush();
    assert.equal(optionsSeen.peerReview,true);assert.equal(optionsSeen.referenceOnly,true);
    assert.equal(s.task(task.id).session,'owner-session');
    const job=s.one('SELECT state,error FROM jobs WHERE task=?',task.id);
    assert.equal(job.state,'done',job.error);
    assert.equal(sent.length,1);assert.equal(sent[0].reply_to,'om_review');assert.equal(sent[0].reply_peer,'ou_peer');
    assert.equal(s.all('SELECT * FROM exchanges').length,0);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('unsupported isolated review reports the limitation without failing the owner task',async()=>{
  const s=new Store(':memory:'),sent=[];
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>{throw Error('当前 Codex 不支持可核验的隔离只读评审，未开始评审');});
  try{
    const task=s.createTask({title:'owner task',project:c.project,runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    s.run('UPDATE tasks SET session=? WHERE id=?','owner-session',task.id);
    svc.receive(event('请审阅项目代码'));await svc.tick();await svc.flush();
    assert.equal(s.task(task.id).session,'owner-session');assert.equal(s.task(task.id).state,'ready');
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',task.id).state,'failed');
    assert.equal(sent.length,1);assert.match(sent[0].body,/不支持可核验的隔离只读评审/);
    assert.equal(sent[0].reply_to,'om_review');
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('bot instructions outside a review cannot inherit a writable execution mode',async()=>{
  const s=new Store(':memory:');let captured;
  const svc=new Service(s,{send:async()=> 'om_result'},c,async(task,kind,prompt,options)=>{
    captured=options;return {session:'session',text:JSON.stringify({reply:'',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    svc.receive(event('请修改配置并部署'));await svc.tick();
    assert.equal(captured.referenceOnly,true);assert.equal(captured.peerReview,true);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a bot request for commit differences does not depend on review keywords',async()=>{
  const s=new Store(':memory:');let captured;
  const svc=new Service(s,{send:async()=> 'om_result'},c,async(task,kind,prompt,options)=>{
    captured=options;return {session:'ephemeral',text:JSON.stringify({reply:'差异已核对',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const admitted=svc.receive(event('请检查固定提交与基线的差异并给出结论'));await svc.tick();
    assert.equal(captured.peerReview,true);assert.equal(captured.referenceOnly,true);
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'done');
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('protocol bot review also uses the isolated path and replies to its exchange',async()=>{
  const s=new Store(':memory:'),sent=[];let captured;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async(task,kind,prompt,options)=>{
    captured=options;
    return {session:'ephemeral',text:JSON.stringify({reply:'只读评审完成',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const envelope={exchange:'peer-exchange',message:'peer-request',inReplyTo:null,to:c.botId,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
    const admitted=svc.receive(event('请 review PR #50\n[agent-collab:v1]'+JSON.stringify(envelope)));
    await svc.tick();await svc.flush();
    assert.equal(captured.peerReview,true);assert.equal(captured.referenceOnly,true);
    assert.equal(s.task(admitted.task).session,null);
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'done');
    assert.equal(sent.length,1);assert.match(sent[0].body,/只读评审完成/);
    assert.match(sent[0].body,/agent-collab:v1/);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a human teammate can request a read-only project review',async()=>{
  const s=new Store(':memory:'),sent=[];let captured;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async(task,kind,prompt,options)=>{
    captured=options;
    return {session:'ephemeral',text:JSON.stringify({reply:'已核对代码',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const admitted=svc.receive({...event('请审查 PR #50 代码'),sender:'ou_colleague',senderType:'user'});
    await svc.tick();await svc.flush();
    assert.equal(captured.peerReview,true);assert.equal(captured.referenceOnly,true);
    assert.equal(s.task(admitted.task).session,null);assert.equal(s.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'done');
    assert.ok(sent.some(out=>out.body.includes('已核对代码')));
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a teammate follow-up without a mention or review keywords remains read-only',async()=>{
  const s=new Store(':memory:');let captured;
  const svc=new Service(s,{send:async()=> 'om_result'},c,async(task,kind,prompt,options)=>{
    captured=options;return {session:'ephemeral',text:JSON.stringify({reply:'只能只读检查',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const task=s.createTask({title:'owner task',project:c.project,runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    s.run('UPDATE tasks SET session=? WHERE id=?','owner-session',task.id);
    const admitted=svc.receive({...event('修复刚才的问题'),sender:'ou_colleague',senderType:'user',mentioned:false});
    assert.equal(admitted.task,task.id);await svc.tick();
    assert.equal(captured.peerReview,true);assert.equal(captured.referenceOnly,true);
    assert.equal(s.task(task.id).session,'owner-session');
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a teammate timeout does not fail or automatically resume the owner task',async()=>{
  const s=new Store(':memory:'),sent=[];
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>{throw Object.assign(Error('只读回合超时'),{code:'AGENT_TIMEOUT',timeoutMs:1000});});
  try{
    const task=s.createTask({title:'owner task',project:c.project,runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    s.run('UPDATE tasks SET session=? WHERE id=?','owner-session',task.id);
    svc.receive({...event('请检查问题'),sender:'ou_colleague',senderType:'user'});await svc.tick();await svc.flush();
    assert.equal(s.task(task.id).state,'ready');assert.equal(s.task(task.id).session,'owner-session');
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',task.id).state,'failed');
    assert.equal(s.all('SELECT id FROM jobs').length,1);assert.ok(sent.some(out=>out.body.includes('只读回合超时')));
    assert.ok(sent.every(out=>out.receive_id_type!=='open_id'));
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('an explicit code review can follow a public-reference question without inheriting its session',async()=>{
  const s=new Store(':memory:');let captured;
  const svc=new Service(s,{send:async()=> 'om_result'},c,async(task,kind,prompt,options)=>{
    captured=options;return {session:'ephemeral',text:JSON.stringify({reply:'已只读检查',next:null,ownerReport:null,progress:null,collaborationResults:null})};
  });
  try{
    const task=s.createTask({title:'reference question',project:c.project,runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    s.run('UPDATE tasks SET session=? WHERE id=?','reference-session',task.id);
    s.run('INSERT INTO meta VALUES(?,?)','task:group-reference:'+task.id,'1');
    svc.receive({...event('请审查 PR #50 代码'),sender:'ou_colleague',senderType:'user'});await svc.tick();
    assert.equal(captured.peerReview,true);assert.equal(captured.referenceOnly,true);
    assert.equal(s.task(task.id).session,'reference-session');
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',task.id).state,'done');
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('an unavailable protocol review returns a correlated failure and closes the exchange',async()=>{
  const s=new Store(':memory:'),sent=[];
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>{throw Error('隔离评审不可用');});
  try{
    const envelope={exchange:'peer-exchange',message:'peer-request',inReplyTo:null,to:c.botId,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
    const admitted=svc.receive(event('请 review PR #50\n[agent-collab:v1]'+JSON.stringify(envelope)));
    await svc.tick();await svc.flush();
    assert.equal(s.task(admitted.task).session,null);assert.equal(s.task(admitted.task).state,'ready');
    assert.equal(s.one('SELECT state FROM exchanges WHERE id=?','peer-exchange').state,'closed');
    assert.equal(sent.length,1);assert.match(sent[0].body,/隔离评审不可用/);
    const result=JSON.parse(sent[0].body.split('\n[agent-collab:v1]')[1]);
    assert.equal(result.exchange,'peer-exchange');assert.equal(result.inReplyTo,'peer-request');
    assert.equal(result.kind,'close');assert.equal(result.expectsReply,false);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a bot review cannot create a follow-up action or owner report',async()=>{
  const s=new Store(':memory:'),sent=[];
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>({
    session:'ephemeral',text:JSON.stringify({reply:'review',next:{recipient:'ou_peer',body:'deploy'},ownerReport:null,progress:null,collaborationResults:null})
  }));
  try{
    const admitted=svc.receive(event('请 review PR #50'));await svc.tick();await svc.flush();
    assert.equal(s.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'failed');
    assert.equal(s.task(admitted.task).state,'ready');assert.equal(s.all('SELECT * FROM exchanges').length,0);
    assert.equal(sent.length,1);assert.match(sent[0].body,/不能发起协作/);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a child-exchange review cannot automatically resume an upstream owner task',async()=>{
  const s=new Store(':memory:'),sent=[];let called=0;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>{called++;return {session:'bad',text:'{}'};});
  try{
    const envelope={exchange:'peer-exchange',message:'peer-request',inReplyTo:null,to:c.botId,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
    const admitted=svc.receive(event('请 review PR #50\n[agent-collab:v1]'+JSON.stringify(envelope)));
    s.run('INSERT INTO exchange_parents VALUES(?,?,?,?)',c.appId,c.chatId,'peer-exchange','upstream');
    await svc.tick();await svc.flush();
    assert.equal(called,0);assert.equal(s.task(admitted.task).state,'ready');
    assert.equal(s.all('SELECT * FROM jobs').length,1);
    assert.equal(sent.length,1);assert.match(sent[0].body,/未自动继续/);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});

test('a review in a previously bound project cannot access the new current project',async()=>{
  const s=new Store(':memory:'),sent=[];let called=0;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async()=>{called++;return {session:'bad',text:'{}'};});
  try{
    const task=s.createTask({title:'old project',project:'/',runtime:c.runtime,owner:c.owner});
    s.run('INSERT INTO conversations VALUES(?,?,?,?)',c.appId,c.chatId,'om_topic',task.id);
    svc.receive(event('请 review PR #50'));await svc.tick();await svc.flush();
    assert.equal(called,0);assert.equal(s.task(task.id).state,'ready');
    assert.equal(sent.length,1);assert.match(sent[0].body,/项目与当前授权项目不一致/);
  }finally{svc.disable();await svc.reactions.stop();s.close();}
});
