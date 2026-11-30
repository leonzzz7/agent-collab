import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {TaskProgress} from '../lib/task-progress.mjs';

const config={owner:'ou_owner'};
const checkpoint=(summary='已核对阶段一',extra={})=>({status:'continue',summary,
  completed:[{step:'阶段一',evidence:'已从实际状态核验'}],remaining:['阶段二'],uncertain:[],...extra});
function fixture(path=':memory:'){
  const store=new Store(path),progress=new TaskProgress(store,config);
  const task=store.createTask({title:'分阶段任务',project:'/tmp',runtime:'codex',owner:config.owner});
  const input={event:{id:'om_original',sender:config.owner,senderType:'user',text:'已授权任务'},replyRoot:'om_topic'};
  const id=store.queue(task.id,'conversation',input);store.run("UPDATE jobs SET state='running' WHERE id=?",id);
  return {store,progress,task,input,job:store.one('SELECT * FROM jobs WHERE id=?',id)};
}
function advance(f,mode,value){
  const id=f.store.tx(()=>{
    const next=f.progress.queue(f.job,mode,value);
    if(next){f.store.run("UPDATE jobs SET state='done' WHERE id=?",f.job.id);f.store.run("UPDATE jobs SET state='running' WHERE id=?",next);}
    return next;
  });
  if(id)f.job=f.store.one('SELECT * FROM jobs WHERE id=?',id);
  return id;
}

test('only explicitly initialized jobs receive progress, and additive migration retains existing jobs',()=>{
  const f=fixture();
  try{
    assert.equal(f.progress.get(f.job.id),null);
    assert.equal(f.progress.recordTrace(f.job.id,{steps:[]}),null);
    assert.equal(f.progress.recordFinal(f.job.id,{session:'session',text:'{}'}),null);
    assert.equal(f.progress.saveCheckpoint(f.job.id,checkpoint()),null);
    assert.equal(f.progress.recordOutputs(f.job.id,[]),null);
    assert.equal(f.progress.recordExecutor(f.job.id,{pid:123,state:'running'}),null);
    assert.deepEqual(f.progress.canContinue(f.job,'reconcile',null),{ok:false,reason:'untracked-job'});
    assert.equal(f.progress.queue(f.job,'reconcile',null),null);
    const first=f.progress.start(f.job);assert.equal(first.run,f.job.id);assert.equal(first.phase,0);
    assert.equal(first.mode,'execute');assert.equal(first.recoveries,0);assert.equal(first.executor,null);
    assert.deepEqual(first.outputs,[]);assert.deepEqual(f.progress.start(f.job),first);
    new TaskProgress(f.store,config);assert.equal(f.store.one('SELECT input FROM jobs WHERE id=?',f.job.id).input,JSON.stringify(f.input));
  }finally{f.store.close();}
});

test('trace projection drops raw execution data and invalidates only a changed result candidate',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    const trace={steps:[{label:'执行命令',status:'completed',durationMs:12,exitCode:0,command:'SECRET_COMMAND',output:'PRIVATE_OUTPUT'}],
      stepCount:1,stepsIncomplete:false,usage:{inputTokens:999},text:'ASSISTANT_PROSE',model:'private-model'};
    let saved=f.progress.recordTrace(f.job.id,trace);
    assert.equal(saved.revision,1);assert.deepEqual(saved.trace,{steps:[{label:'执行命令',status:'completed',durationMs:12,exitCode:0}],stepCount:1,stepsIncomplete:false});
    f.progress.recordFinal(f.job.id,{session:'native-session',text:'{"reply":"result","next":null}',presentation:{status:'completed'}});
    saved=f.progress.recordTrace(f.job.id,{...trace,text:'DIFFERENT_RAW_PROSE'});
    assert.equal(saved.revision,1);assert.equal(saved.final.revision,1);
    saved=f.progress.recordTrace(f.job.id,{...trace,steps:[{label:'执行命令',status:'inProgress'}],stepCount:2});
    assert.equal(saved.revision,2);assert.equal(saved.final,null);
    const row=f.store.one('SELECT progress FROM jobs WHERE id=?',f.job.id).progress;
    for(const raw of ['SECRET_COMMAND','PRIVATE_OUTPUT','ASSISTANT_PROSE','inputTokens','private-model'])assert.ok(!row.includes(raw));
    saved=f.progress.recordTrace(f.job.id,{steps:Array.from({length:60},()=>({label:'UNKNOWN_RAW',status:'invented',durationMs:-1,exitCode:1.5}))});
    assert.equal(saved.trace.steps.length,50);assert.equal(saved.trace.stepsIncomplete,true);
    assert.deepEqual(saved.trace.steps[0],{label:'工具调用',status:'unknown'});
  }finally{f.store.close();}
});

test('checkpoint structure, item lengths and total byte size are bounded before writes',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);const original=f.progress.saveCheckpoint(f.job.id,checkpoint());
    for(const invalid of [null,[],{},checkpoint('',{}),checkpoint('ok',{status:'done'}),
      checkpoint('ok',{completed:[{step:'one',evidence:'proof',command:'raw'}]}),
      checkpoint('ok',{remaining:[{}]}),checkpoint('ok',{uncertain:Array(41).fill('unknown')}),
      checkpoint('ok',{completed:[{step:'x'.repeat(501),evidence:'proof'}]}),
      checkpoint('ok',{completed:Array.from({length:20},()=>({step:'s',evidence:'中'.repeat(1000)}))})]){
      assert.throws(()=>f.progress.saveCheckpoint(f.job.id,invalid),/检查点/);
      assert.deepEqual(f.progress.get(f.job.id),original);
    }
  }finally{f.store.close();}
});

test('result candidates and actual output IDs persist independently from business completion',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    const candidate={session:'native-session',text:'{"reply":"private result","next":null}',presentation:{status:'failed'}};
    let saved=f.progress.recordFinal(f.job.id,{...candidate,ignored:'not saved'});
    assert.deepEqual(saved.final,{...candidate,revision:0});
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',f.job.id).state,'running');
    assert.equal(f.store.task(f.task.id).state,'ready');
    assert.equal(f.store.all('SELECT * FROM outbox').length,0);
    assert.throws(()=>f.progress.recordFinal(f.job.id,{session:'s',text:'中'.repeat(20000)}),/超出限制/);
    const out=f.store.send('oc_group','om_topic','result');
    saved=f.progress.recordOutputs(f.job.id,[out,out]);assert.deepEqual(saved.outputs,[out]);
    assert.throws(()=>f.progress.recordOutputs(f.job.id,['not-an-outbox-id']),/投递记录/);
    assert.deepEqual(f.progress.get(f.job.id).final,{...candidate,revision:0});
  }finally{f.store.close();}
});

test('continuations retain original input and logical run without sending or replaying work',()=>{
  const f=fixture();
  try{
    const first=f.job.id;f.progress.start(f.job);f.progress.saveCheckpoint(first,checkpoint());
    f.progress.recordTrace(first,{steps:[],stepCount:0});f.progress.recordFinal(first,{session:'native-session',text:'{}'});
    const id=f.progress.queue(f.job,'reconcile',checkpoint());assert.ok(id);
    const next=f.store.one('SELECT * FROM jobs WHERE id=?',id),saved=f.progress.get(id);
    assert.equal(next.kind,'conversation');assert.equal(next.task,f.task.id);assert.equal(next.state,'pending');
    assert.deepEqual(JSON.parse(next.input),{...f.input,continuationOf:first});
    assert.equal(saved.run,first);assert.equal(saved.phase,1);assert.equal(saved.mode,'reconcile');assert.equal(saved.recoveries,1);
    assert.deepEqual(saved.checkpoint,checkpoint());assert.equal(saved.trace,null);assert.deepEqual(saved.previousTrace,{steps:[],stepCount:0,stepsIncomplete:false});assert.equal(saved.executor,null);assert.equal(saved.final,null);assert.deepEqual(saved.outputs,[]);
    assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',first).state,'running');
    assert.equal(f.store.task(f.task.id).state,'ready');assert.equal(f.store.all('SELECT * FROM outbox').length,0);
    assert.deepEqual(f.progress.canContinue(f.job,'reconcile',checkpoint()),{ok:false,reason:'already-queued'});
    assert.equal(f.progress.queue(f.job,'reconcile',checkpoint()),null);
  }finally{f.store.close();}
});

test('continuation and checkpoint changes participate in caller transaction rollback',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    assert.throws(()=>f.store.tx(()=>{
      f.progress.saveCheckpoint(f.job.id,checkpoint());assert.ok(f.progress.queue(f.job,'execute',checkpoint()));throw Error('rollback');
    }),/rollback/);
    assert.equal(f.store.all('SELECT * FROM jobs').length,1);assert.equal(f.progress.get(f.job.id).checkpoint,null);
  }finally{f.store.close();}
});

test('unknown operations require reconciliation, even if no remaining work is listed',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);const value=checkpoint('结果待核对',{remaining:[],uncertain:['远端操作可能已成功']});
    assert.deepEqual(f.progress.canContinue(f.job,'execute',value),{ok:false,reason:'unresolved-operations'});
    assert.deepEqual(f.progress.canContinue(f.job,'reconcile',value),{ok:true,reason:null});
    assert.ok(f.progress.queue(f.job,'reconcile',value));
  }finally{f.store.close();}
});

test('protected tasks, changed owners, stopped jobs and newer original input block continuation',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    for(const state of ['paused','cancelled','waiting_approval','failed','uncertain']){
      f.store.run('UPDATE tasks SET state=? WHERE id=?',state,f.task.id);
      assert.deepEqual(f.progress.canContinue(f.job,'reconcile',checkpoint()),{ok:false,reason:'task-protected'});
      assert.equal(f.progress.queue(f.job,'reconcile',checkpoint()),null);
    }
    f.store.run("UPDATE tasks SET state='ready',owner='ou_other' WHERE id=?",f.task.id);
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint()).reason,'owner-changed');
    f.store.run('UPDATE tasks SET owner=? WHERE id=?',config.owner,f.task.id);
    f.store.run("UPDATE jobs SET state='failed' WHERE id=?",f.job.id);
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint()).reason,'job-not-running');
    f.store.run("UPDATE jobs SET state='running' WHERE id=?",f.job.id);
    f.store.queue(f.task.id,'conversation',{...f.input,event:{...f.input.event,id:'om_new',text:'new request'}});
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint()).reason,'new-input');
    assert.equal(f.progress.queue(f.job,'reconcile',checkpoint()),null);
  }finally{f.store.close();}
});

test('active executor identity must close before another phase can be queued',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    for(const executor of [{pid:0,state:'running'},{pid:1.5,state:'closed'},{pid:123,state:'unknown'}])assert.throws(()=>f.progress.recordExecutor(f.job.id,executor),/身份无效/);
    f.progress.recordExecutor(f.job.id,{pid:123,state:'running'});
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint()).reason,'executor-running');
    assert.throws(()=>f.progress.recordExecutor(f.job.id,{pid:456,state:'running'}),/尚未关闭/);
    f.progress.recordExecutor(f.job.id,{pid:123,state:'closed'});
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint()).ok,true);
    assert.ok(f.progress.queue(f.job,'reconcile',checkpoint()));
  }finally{f.store.close();}
});

test('two recoveries and twelve total phases bound automatic continuation',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);
    assert.ok(advance(f,'reconcile',checkpoint('one')));assert.ok(advance(f,'reconcile',checkpoint('two')));
    assert.equal(f.progress.canContinue(f.job,'reconcile',checkpoint('three')).reason,'recovery-limit');
    assert.equal(f.progress.queue(f.job,'reconcile',checkpoint('three')),null);
    for(let phase=3;phase<12;phase++)assert.ok(advance(f,'execute',checkpoint('phase '+phase,{completed:[{step:'阶段 '+phase,evidence:'新增核验成果'}]})));
    assert.equal(f.progress.get(f.job.id).phase,11);
    assert.equal(f.progress.canContinue(f.job,'execute',checkpoint('phase twelve')).reason,'phase-limit');
    assert.equal(f.progress.queue(f.job,'execute',checkpoint('phase twelve')),null);
    assert.equal(f.store.all('SELECT * FROM jobs').length,12);
  }finally{f.store.close();}
});

test('two successive unchanged checkpoints stop a stalled run, while real checkpoint changes permit progress',()=>{
  const f=fixture();
  try{
    f.progress.start(f.job);const value=checkpoint();
    assert.ok(advance(f,'execute',value));
    f.progress.saveCheckpoint(f.job.id,value);assert.ok(advance(f,'execute',checkpoint('仅修改总结',{status:'complete'})));
    assert.equal(f.progress.canContinue(f.job,'execute',checkpoint('再次改写总结')).reason,'no-progress');
    assert.equal(f.progress.queue(f.job,'execute',value),null);
    assert.ok(advance(f,'execute',checkpoint('new progress',{completed:[{step:'阶段二',evidence:'新增核验成果'}],remaining:[]})));
    assert.equal(f.progress.get(f.job.id).stalled,0);
  }finally{f.store.close();}
});

test('private per-job progress and delivery identity survive SQLite reopen without queueing anything',()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-task-progress-')),path=join(dir,'state.sqlite');
  let f=fixture(path),store;
  try{
    f.progress.start(f.job);f.progress.saveCheckpoint(f.job.id,checkpoint());
    f.progress.recordExecutor(f.job.id,{pid:123,state:'closed'});
    const out=f.store.send('oc_group','om_topic','saved result');f.progress.recordOutputs(f.job.id,[out]);
    f.progress.recordFinal(f.job.id,{session:'native-session',text:'{"reply":"saved result","next":null}'});
    const saved=f.progress.get(f.job.id),id=f.job.id;
    f.store.close();f=null;store=new Store(path);const reopened=new TaskProgress(store,config);
    assert.deepEqual(reopened.get(id),saved);assert.equal(store.all('SELECT * FROM jobs').length,1);
    assert.equal(store.one('SELECT state FROM outbox WHERE id=?',out).state,'pending');
    assert.equal(store.one('SELECT state FROM jobs WHERE id=?',id).state,'running');
  }finally{f?.store.close();store?.close();rmSync(dir,{recursive:true,force:true});}
});
