import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {syncResultDelivery,resultDeliveryStatus} from '../lib/result-delivery.mjs';

const config={owner:'ou_owner',chatId:'oc_group',chatType:'group'};
function fixture(path=':memory:',cfg=config){
  const store=new Store(path);
  if(!store.all('PRAGMA table_info(jobs)').some(column=>column.name==='progress'))store.db.exec('ALTER TABLE jobs ADD COLUMN progress TEXT');
  const task=store.createTask({title:'PRIVATE_TASK_TITLE',project:'/tmp',runtime:'codex',owner:cfg.owner});
  const job=store.queue(task.id,'conversation',{replyRoot:'om_source'});
  store.run("UPDATE jobs SET state='done' WHERE id=?",job);
  return {store,task,job};
}
function result(f,state='failed',extra={}){
  const id=extra.ownerDirect?f.store.sendDirect(config.owner,'PRIVATE_RESULT_BODY token=NEVER_TOKEN'):f.store.send(extra.chat||config.chatId,'om_source','PRIVATE_RESULT_BODY token=NEVER_TOKEN');
  f.store.run('UPDATE outbox SET state=?,error=? WHERE id=?',state,state==='failed'?'发送失败；保留相同幂等键':null,id);
  const progress=JSON.parse(f.store.one('SELECT progress FROM jobs WHERE id=?',f.job).progress||'{"version":1,"outputs":[]}');
  progress.outputs.push(id);
  f.store.run('UPDATE jobs SET progress=? WHERE id=?',JSON.stringify(progress),f.job);
  return id;
}

test('failed result creates one minimal durable owner alert without modifying original delivery',()=>{
  const f=fixture();try{
    const id=result(f),before=f.store.one('SELECT * FROM outbox WHERE id=?',id);
    const [alert]=syncResultDelivery(f.store,config);
    assert.ok(alert);assert.deepEqual(syncResultDelivery(f.store,config),[]);
    assert.deepEqual(f.store.one('SELECT * FROM outbox WHERE id=?',id),before);
    const out=f.store.one('SELECT * FROM outbox WHERE id=?',alert);
    assert.equal(out.chat,config.owner);assert.equal(out.receive_id_type,'open_id');
    for(const value of [f.task.id,config.chatId,'om_source',id])assert.ok(out.body.includes(value));
    for(const value of ['PRIVATE_RESULT_BODY','PRIVATE_TASK_TITLE','NEVER_TOKEN'])assert.ok(!out.body.includes(value));
    assert.match(out.body,/无需重跑/);assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,1);
    assert.deepEqual(resultDeliveryStatus(f.store,f.job).map(value=>({...value})),[{id,state:'failed',remote:null,error:'发送失败；保留相同幂等键'}]);
    f.store.run("UPDATE outbox SET state='failed' WHERE id=?",alert);
    assert.deepEqual(syncResultDelivery(f.store,config),[]);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,2);
  }finally{f.store.close();}
});

test('pending and sent result projections do not schedule execution or alerts',()=>{
  const f=fixture();try{
    const pending=result(f,'pending'),sent=result(f,'sent');
    f.store.run('UPDATE outbox SET remote=? WHERE id=?','om_delivered',sent);
    assert.deepEqual(syncResultDelivery(f.store,config),[]);
    assert.deepEqual(resultDeliveryStatus(f.store,f.job).map(value=>({...value})),[
      {id:pending,state:'pending',remote:null,error:null},{id:sent,state:'sent',remote:'om_delivered',error:null}
    ]);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM jobs').n,1);
  }finally{f.store.close();}
});

test('owner private failures stay observable without another same-channel alert',()=>{
  for(const privateScope of [false,true]){
    const f=fixture();try{
      result(f,'failed',{ownerDirect:!privateScope});
      assert.deepEqual(syncResultDelivery(f.store,privateScope?{...config,chatType:'p2p'}:config),[]);
      assert.equal(resultDeliveryStatus(f.store,f.job)[0].state,'failed');
      assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
    }finally{f.store.close();}
  }
});

test('owner changes and protected task states do not expose old task metadata',()=>{
  for(const state of ['paused','cancelled','uncertain']){
    const f=fixture();try{
      result(f);f.store.run('UPDATE tasks SET state=? WHERE id=?',state,f.task.id);
      assert.deepEqual(syncResultDelivery(f.store,config),[]);
      assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
    }finally{f.store.close();}
  }
  const f=fixture();try{
    result(f);assert.deepEqual(syncResultDelivery(f.store,{...config,owner:'ou_replacement'}),[]);
    assert.equal(f.store.one('SELECT COUNT(*) n FROM outbox').n,1);
  }finally{f.store.close();}
});

test('SQLite reopen preserves the same failed UUID and one alert receipt',()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-result-delivery-')),path=join(dir,'state.sqlite');
  let store;
  try{
    const f=fixture(path);store=f.store;const id=result(f),[alert]=syncResultDelivery(store,config),job=f.job;
    store.close();store=new Store(path);
    assert.deepEqual(syncResultDelivery(store,config),[]);
    assert.equal(resultDeliveryStatus(store,job)[0].id,id);
    assert.equal(store.one('SELECT COUNT(*) n FROM outbox').n,2);
    assert.equal(store.one('SELECT value FROM meta WHERE key=?','result-delivery-alert:'+id).value,alert);
    assert.equal(store.one('SELECT COUNT(*) n FROM jobs').n,1);
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});

test('separate group stores retain separate results and alerts',()=>{
  const first=fixture(),second=fixture();try{
    const firstId=result(first),secondId=result(second,'failed',{chat:'oc_other'});
    syncResultDelivery(first.store,config);
    assert.deepEqual(resultDeliveryStatus(first.store,second.job),[]);
    assert.equal(second.store.one('SELECT COUNT(*) n FROM outbox').n,1);
    syncResultDelivery(second.store,{...config,chatId:'oc_other'});
    assert.equal(first.store.one('SELECT COUNT(*) n FROM outbox').n,2);
    assert.equal(second.store.one('SELECT COUNT(*) n FROM outbox').n,2);
    assert.equal(resultDeliveryStatus(first.store,first.job)[0].id,firstId);
    assert.equal(resultDeliveryStatus(second.store,second.job)[0].id,secondId);
  }finally{first.store.close();second.store.close();}
});

test('legacy or malformed progress does not create delivery alerts',()=>{
  const legacy=new Store(':memory:');try{
    assert.deepEqual(syncResultDelivery(legacy,config),[]);
    assert.deepEqual(resultDeliveryStatus(legacy,'missing'),[]);
  }finally{legacy.close();}
  const f=fixture();try{
    result(f);
    for(const progress of [null,'invalid JSON','{}','{"version":1,"outputs":null}']){
      f.store.run('UPDATE jobs SET progress=? WHERE id=?',progress,f.job);
      assert.deepEqual(syncResultDelivery(f.store,config),[]);
      assert.deepEqual(resultDeliveryStatus(f.store,f.job),[]);
    }
  }finally{f.store.close();}
});
