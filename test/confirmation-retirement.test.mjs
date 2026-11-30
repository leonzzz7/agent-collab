import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {OwnerConfirmations} from '../lib/owner-confirmations.mjs';
import {TaskProgress} from '../lib/task-progress.mjs';

const config={appId:'cli_retirement',chatId:'oc_original',owner:'ou_owner'};
let serial=0;
function fixture(c={}){
  const store=new Store(':memory:'),cfg={...config,...c},confirmations=new OwnerConfirmations(store,cfg);
  const task=store.createTask({title:'existing authorized task',project:'/tmp',runtime:'codex',owner:cfg.owner});
  return {store,cfg,confirmations,task,input:{event:{id:'om_request'},replyRoot:'om_original'}};
}
function seed(f,{mode='decision',state='pending',outState='pending'}={}){
  const id='A-'+(++serial).toString(16).padStart(12,'0');
  const out=f.store.sendDirect(f.cfg.owner,'Legacy approval /confirm '+id);
  f.store.run('UPDATE outbox SET state=?,remote=? WHERE id=?',outState,outState==='sent'?'om_sent_'+serial:null,out);
  f.store.run('INSERT INTO owner_confirmations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',id,f.task.id,f.input.replyRoot,f.cfg.owner,
    'PRIVATE_SCOPE',String(serial),state,out,null,Date.now(),null,mode,'oc_owner_private');
  return {id,out,mode};
}
const state=(f,id)=>f.store.one('SELECT state FROM outbox WHERE id=?',id).state;

test('all former request modes are inert and cannot create private approvals or grant execution',()=>{
  const f=fixture();
  try{
    for(const mode of ['decision','sensitive','review','native','conversation'])assert.equal(f.confirmations.request(f.task,f.input.replyRoot,'scope',{mode}),null);
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.store.all('SELECT * FROM outbox').length,0);assert.equal(f.store.all('SELECT * FROM jobs').length,0);
    assert.equal(f.store.task(f.task.id).state,'ready');
  }finally{f.store.close();}
});

test('native and review refusals are immediate, redacted, deduplicated notices in the original topic',async()=>{
  const f=fixture();
  try{
    const raw={command:'SECRET_COMMAND',reason:'SECRET_REASON',grantRoot:'SECRET_PATH',secret:'SECRET_VALUE',changes:'x'.repeat(10000)};
    assert.deepEqual(await f.confirmations.native(f.task,f.input,'item/commandExecution/requestApproval',raw),{decision:'decline'});
    assert.deepEqual(await f.confirmations.native(f.task,f.input,'item/fileChange/requestApproval',raw),{decision:'decline'});
    f.store.tx(()=>assert.equal(f.confirmations.reviewed(f.task,f.input,{action:raw,review:{rationale:'PRIVATE_REVIEW',riskLevel:'critical'}}),null));
    assert.equal(f.confirmations.reviewed(f.task,f.input,{action:raw,review:{rationale:'PRIVATE_REVIEW'}}),null);
    const rows=f.store.all('SELECT * FROM outbox');assert.equal(rows.length,2);
    for(const out of rows){
      assert.equal(out.chat,f.cfg.chatId);assert.equal(out.root,f.input.replyRoot);assert.equal(out.receive_id_type,'chat_id');
      assert.match(out.body,/受阻/);assert.match(out.body,/未授予/);
      for(const privateText of ['SECRET_COMMAND','SECRET_REASON','SECRET_PATH','SECRET_VALUE','PRIVATE_REVIEW','A-','/confirm','/reject'])assert.ok(!out.body.includes(privateText));
    }
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);assert.equal(f.store.all('SELECT * FROM jobs').length,0);
    assert.equal(f.store.task(f.task.id).state,'ready');
  }finally{f.store.close();}
});

test('late or malformed old approval replies are consumed without private replies, new jobs or authorization',()=>{
  const f=fixture();
  try{
    const legacy=seed(f,{outState:'sent'}),before=f.store.all('SELECT * FROM outbox');
    for(const text of ['/confirm '+legacy.id,'/reject '+legacy.id,'/confirm A-unknown','/reject A-','/confirm A-unknown trailing text']){
      for(const senderType of ['user','app'])assert.deepEqual(f.confirmations.receive({text,senderType,sender:'ou_other',chatType:'group'}),{ignored:'confirmation-retired'});
    }
    assert.equal(f.confirmations.receive({text:'普通任务指令'}),null);
    assert.equal(f.store.one('SELECT state FROM owner_confirmations WHERE id=?',legacy.id).state,'pending');
    assert.deepEqual(f.store.all('SELECT * FROM outbox'),before);assert.equal(f.store.all('SELECT * FROM jobs').length,0);
    assert.equal(f.store.task(f.task.id).state,'ready');
  }finally{f.store.close();}
});

test('migration retires pending approvals and all verified delayed copies while preserving sent audit and unrelated notices',()=>{
  const f=fixture();
  try{
    const pending=seed(f,{mode:'native'}),sent=seed(f,{mode:'decision',outState:'sent'}),approved=seed(f,{state:'approved',outState:'sent'}),expired=seed(f,{state:'expired',outState:'failed'});
    const topic=f.store.send(f.cfg.chatId,f.input.replyRoot,'old approval topic copy');
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-approval-notice:verified',JSON.stringify({outbox:topic,confirmation:pending.id}));
    const refresh=f.store.sendDirect(f.cfg.owner,'old refresh reply');
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-decision-refresh:verified',refresh);
    const resolvedCopy=f.store.send(f.cfg.chatId,f.input.replyRoot,'old resolved decision copy');
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-report:resolved',JSON.stringify({outbox:resolvedCopy,confirmation:approved.id}));
    const ordinary=f.store.sendDirect(f.cfg.owner,'ordinary progress mentioning A-'+pending.id);
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-report:ordinary',JSON.stringify({outbox:ordinary,confirmation:null}));
    const invalid=f.store.send(f.cfg.chatId,'om_other','unverified metadata target');
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-report:invalid',JSON.stringify({outbox:invalid,confirmation:'A-unknown'}));
    const wrongScope=f.store.send('oc_other_group','om_other','other scope notice');
    f.store.run('INSERT INTO meta VALUES(?,?)','owner-report:wrong-scope',JSON.stringify({outbox:wrongScope,confirmation:pending.id}));
    f.store.run('INSERT INTO meta VALUES(?,?)','task:owner-decision:'+f.task.id,sent.id);
    const beforeSent=f.store.one('SELECT * FROM outbox WHERE id=?',sent.out);
    const counts=f.confirmations.retirePending();assert.equal(counts.retired,2);
    for(const id of [pending.out,expired.out,topic,refresh,resolvedCopy])assert.equal(state(f,id),'cancelled');
    for(const id of [ordinary,invalid,wrongScope])assert.equal(state(f,id),'pending');
    assert.deepEqual(f.store.one('SELECT * FROM outbox WHERE id=?',sent.out),beforeSent);
    assert.equal(state(f,approved.out),'sent');
    assert.equal(f.store.one('SELECT state FROM owner_confirmations WHERE id=?',approved.id).state,'approved');
    assert.equal(f.store.one('SELECT state FROM owner_confirmations WHERE id=?',expired.id).state,'expired');
    assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','task:owner-decision:'+f.task.id),undefined);
    assert.equal(f.confirmations.retirePending().retired,0);
  }finally{f.store.close();}
});

test('waiting legacy approval jobs stop without replaying normal owner requests or read-only consultation results',()=>{
  const f=fixture();
  try{
    const legacy=seed(f);f.store.run("UPDATE tasks SET state='waiting_approval' WHERE id=?",f.task.id);
    const waiting=f.store.queue(f.task.id,'conversation',{request:'old'});f.store.run("UPDATE jobs SET state='waiting_approval' WHERE id=?",waiting);
    const oldInput={event:{source:'owner-confirmation',ownerConfirmation:{id:legacy.id},sender:f.cfg.owner,senderType:'user'}};
    const derived=f.store.queue(f.task.id,'conversation',oldInput);
    const continuation=f.store.queue(f.task.id,'conversation',{continuationOf:waiting});
    const execute=f.store.queue(f.task.id,'execute',{request:'old execution'});
    const callback=f.store.queue(f.task.id,'conversation',{consultationResult:{message:'om_result'}});
    const fresh=f.store.queue(f.task.id,'conversation',{event:{senderType:'user',sender:f.cfg.owner,id:'om_new_owner'}});
    // A fresh owner message normally supersedes internal phases already. Reset
    // this row to exercise retirement's independent handling of old ledgers.
    f.store.run("UPDATE jobs SET state='pending' WHERE id=?",continuation);
    f.confirmations.retirePending();
    assert.equal(f.store.task(f.task.id).state,'failed');
    for(const id of [waiting,derived,continuation,execute]){
      assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'cancelled');
      assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','job:confirmation-retired:'+id));
    }
    for(const id of [callback,fresh])assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',id).state,'pending');
    assert.equal(f.store.nextJob(),undefined);assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+f.task.id));
    assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','job:confirmation-retired:'+fresh),undefined);
  }finally{f.store.close();}
});

test('retirement after crash blocks uncertain native/review work without losing its progress facts',()=>{
  for(const mode of ['native','review']){
    const f=fixture();
    try{
      seed(f,{mode});const progress=new TaskProgress(f.store,f.cfg);
      const job=f.store.queue(f.task.id,'conversation',{event:{id:'om_interrupted'}});progress.start({id:job});
      progress.saveCheckpoint(job,{status:'blocked',summary:'unknown prior effects',completed:[],remaining:['inspect'],uncertain:['PRIVATE_UNKNOWN_FACT']});
      const before=f.store.one('SELECT progress FROM jobs WHERE id=?',job).progress;
      f.store.run("UPDATE jobs SET state='uncertain' WHERE id=?",job);f.store.run("UPDATE tasks SET state='uncertain' WHERE id=?",f.task.id);
      f.confirmations.retirePending();
      assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',job).state,'failed');assert.equal(f.store.task(f.task.id).state,'failed');
      assert.equal(f.store.one('SELECT progress FROM jobs WHERE id=?',job).progress,before);
      assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','job:confirmation-retired:'+job));assert.equal(f.store.nextJob(),undefined);
      assert.equal(f.store.all("SELECT * FROM outbox WHERE state='pending'").length,0);
    }finally{f.store.close();}
  }
});

test('constructor retirement marks a running legacy job without interrupting it or marking future jobs',()=>{
  const f=fixture();
  try{
    seed(f,{mode:'native'});const running=f.store.queue(f.task.id,'conversation',{event:{id:'om_running'}});
    f.store.run("UPDATE jobs SET state='running' WHERE id=?",running);
    new OwnerConfirmations(f.store,f.cfg);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',running).state,'running');
    assert.ok(f.store.one('SELECT value FROM meta WHERE key=?','job:confirmation-retired:'+running));
    const future=f.store.queue(f.task.id,'conversation',{event:{id:'om_future',sender:f.cfg.owner,senderType:'user'}});
    assert.equal(f.store.one('SELECT value FROM meta WHERE key=?','job:confirmation-retired:'+future),undefined);
    assert.equal(f.confirmations.interruptNative().retired,0);
  }finally{f.store.close();}
});

test('resolved approval derivations retire conservatively while another group scope stays untouched',()=>{
  const a=fixture({chatId:'oc_a'}),b=fixture({chatId:'oc_b'});
  try{
    const legacy=seed(a,{state:'approved',outState:'sent'}),other=seed(b);
    const derived=a.store.queue(a.task.id,'conversation',{event:{source:'owner-confirmation',ownerConfirmation:{id:legacy.id}}});
    const ordinary=a.store.queue(a.task.id,'conversation',{event:{sender:a.cfg.owner,senderType:'user',id:'om_fresh'}});
    a.confirmations.retirePending();
    assert.equal(a.store.one('SELECT state FROM jobs WHERE id=?',derived).state,'cancelled');
    assert.equal(a.store.one('SELECT state FROM jobs WHERE id=?',ordinary).state,'pending');
    assert.equal(a.store.task(a.task.id).state,'ready');assert.equal(b.store.one('SELECT state FROM owner_confirmations WHERE id=?',other.id).state,'pending');
    assert.equal(state(b,other.out),'pending');
    a.confirmations.reviewed(a.task,a.input,{secret:'never exposed'});
    const notice=a.store.all("SELECT * FROM outbox WHERE body LIKE '%受阻%'" );assert.equal(notice.length,1);assert.equal(notice[0].chat,'oc_a');
    assert.equal(b.store.all("SELECT * FROM outbox WHERE body LIKE '%受阻%'").length,0);
  }finally{a.store.close();b.store.close();}
});
