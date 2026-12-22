import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';

const config={appId:'cli_progress',chatId:'oc_progress',chatType:'group',owner:'ou_owner',botId:'ou_bot',
  project:'/tmp',runtime:'codex',model:'test-model',executionMode:'reviewed-autonomy'};
const exited=spawnSync(process.execPath,['-e','']);
assert.equal(exited.status,0);
const deadPid=exited.pid;
const event=(id='om_request',extra={})=>({app:config.appId,chat:config.chatId,chatType:'group',id,
  sender:config.owner,senderType:'user',mentioned:true,text:'完成阶段 A、B 并告知结果',created:Date.now()+1,...extra});
const checkpoint=(status='continue',extra={})=>({status,summary:'阶段 A 已验证',
  completed:[{step:'阶段 A',evidence:'实际对象状态显示 A 已完成'}],remaining:['完成阶段 B 并通知'],uncertain:[],...extra});
const result=(reply,progress=null,extra={})=>({session:'progress-native-session',
  text:JSON.stringify({reply,next:null,ownerReport:null,progress,...extra})});
const timeout=()=>Object.assign(Error('test turn deadline'),{code:'AGENT_TIMEOUT',timeoutMs:900000,executorExited:true});
const trace=options=>options.onProgress?.({steps:[{label:'执行命令',status:'completed',exitCode:0}],stepCount:1});

function fixture(t,options={}){
  const store=new Store(options.path||':memory:'),sent=[],calls=[],own=new Map();
  let serial=0;
  const cfg={...config,...options.config};
  const transport={
    async send(out){sent.push({...out});if(options.deliveryFailure?.(out))throw Error('delivery unavailable');return 'om_sent_'+(++serial);},
    async ownerMember(){return true;},
    async ownReactions(message,emoji){return [...(own.get(message+':'+emoji)||[])];},
    async addReaction(message,emoji){const id='r'+(++serial);own.set(message+':'+emoji,[id]);return id;},
    async removeReaction(message,id){for(const [key,ids] of own)if(key.startsWith(message+':'))own.set(key,ids.filter(value=>value!==id));}
  };
  const service=new Service(store,transport,cfg,async(task,kind,prompt,runtimeOptions)=>{
    const job=store.one("SELECT id,input FROM jobs WHERE task=? AND state='running'",task.id);
    const call={task:task.id,kind,prompt,options:runtimeOptions,job:job.id,input:JSON.parse(job.input)};
    calls.push(call);runtimeOptions.onSession('progress-native-session');
    if(options.lifecycle!==false)runtimeOptions.onExecutor?.({pid:deadPid,state:'running'});
    try{return await options.runner(task,kind,prompt,runtimeOptions,call);}
    finally{if(options.lifecycle!==false)runtimeOptions.onExecutor?.({pid:deadPid,state:'closed'});}
  });
  let closed=false;
  const close=async()=>{if(closed)return;closed=true;service.disable();await service.reactions.stop();store.close();};
  t.after(close);
  return {store,service,cfg,sent,calls,close};
}
async function tick(f){await f.service.tick();await f.service.reactions.flush();await f.service.flush();}
const pending=f=>f.store.all("SELECT id,input FROM jobs WHERE state='pending' ORDER BY rowid");
const replies=(f,body)=>f.store.all('SELECT * FROM outbox WHERE body=?',body);

test('a complex task checkpoints one phase, then completes remaining work and notifies once',async t=>{
  let a=0,b=0;
  const f=fixture(t,{runner:async()=>{
    if(!a){a++;return result('阶段 A 进度不应作为最终回复发送',checkpoint());}
    b++;return result('所有阶段已验证完成',checkpoint('complete',{summary:'A、B 已完成',
      completed:[{step:'阶段 A',evidence:'A 已完成'},{step:'阶段 B',evidence:'B 已完成'}],remaining:[]}));
  }});
  const task=f.service.receive(event());await tick(f);
  assert.equal(a,1);assert.equal(b,0);assert.equal(pending(f).length,1);
  assert.equal(replies(f,'阶段 A 进度不应作为最终回复发送').length,0);
  const first=f.calls[0].job;
  assert.equal(f.service.progress.get(first).checkpoint.completed[0].step,'阶段 A');
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',first).state,'done');
  await tick(f);await tick(f);
  assert.equal(a,1);assert.equal(b,1);assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);
  assert.equal(f.calls[1].task,task.task);assert.equal(f.store.task(task.task).session,'progress-native-session');
  assert.ok(f.calls[1].prompt.includes('executionProgress'));assert.ok(f.calls[1].prompt.includes('A 已完成')||f.calls[1].prompt.includes('A 已验证'));
  const final=replies(f,'所有阶段已验证完成');assert.equal(final.length,1);assert.equal(final[0].root,'om_request');
  assert.deepEqual(f.service.progress.get(f.calls[1].job).outputs,[final[0].id]);
});

test('same-topic collaboration waits for a checkpoint without replacing the original owner input',async t=>{
  for(const senderType of ['app','user']){
    const f=fixture(t,{runner:async(task,kind,prompt,options,call)=>{
      if(f.calls.length===1){
        f.service.receive(event('om_peer',{root:'om_request',sender:'ou_peer',senderType,text:'请核对测试范围'}));
        return result('',checkpoint());
      }
      if(options.referenceOnly)return result('已核对测试范围',null,{ownerReport:{
        reason:'decision',result:'另有一项范围外的请求',remaining:'尚未授权',nextStep:'请本人确认新范围'}});
      return result('后续步骤完成',checkpoint('complete',{remaining:[]}));
    }});
    f.service.receive(event());await tick(f);await tick(f);await tick(f);
    assert.deepEqual(f.calls.map(c=>c.input.event.id),['om_request','om_peer','om_request']);
    assert.ok(f.calls[1].options.referenceOnly);
    assert.equal(f.service.progress.get(f.calls[2].job).run,f.calls[0].job);
    assert.equal(replies(f,'后续步骤完成').length,1);
  }
});

test('owner timeout with a pending collaborator still reconciles before any remaining action',async t=>{
  const f=fixture(t,{runner:async(task,kind,prompt,options)=>{
    if(f.calls.length===1){
      f.service.receive(event('om_peer',{root:'om_request',sender:'ou_peer',senderType:'app',text:'核验请求'}));
      trace(options);throw timeout();
    }
    if(options.referenceOnly)return result('核验结论');
    if(options.recovery)return result('',checkpoint());
    return result('仅完成 B',checkpoint('complete',{remaining:[]}));
  }});
  f.service.receive(event());for(let n=0;n<5;n++)await tick(f);
  assert.deepEqual(f.calls.map(c=>c.options.referenceOnly?'peer':c.options.recovery?'check':'work'),['work','peer','check','work']);
  assert.equal(replies(f,'仅完成 B').length,1);
});

test('hard timeout reconciles effects before running only the remaining authorized step',async t=>{
  let effectA=0,effectB=0;
  const f=fixture(t,{runner:async(task,kind,prompt,options)=>{
    if(effectA===0){effectA++;trace(options);throw timeout();}
    if(options.recovery){
      assert.equal(effectA,1);assert.equal(effectB,0);
      assert.match(prompt,/"recovery":true/);
      return result('',checkpoint('continue',{summary:'已查明 A 成功、B 未执行',
        completed:[{step:'阶段 A',evidence:'独立查询确认 A 已完成'}]}));
    }
    effectB++;return result('核对后完成 B',checkpoint('complete',{summary:'核对并完成全部步骤',remaining:[]}));
  }});
  f.service.receive(event());await tick(f);
  assert.equal(effectA,1);assert.equal(effectB,0);assert.equal(pending(f).length,1);
  await tick(f);
  assert.equal(f.calls[1].options.recovery,true);assert.equal(effectB,0);assert.equal(pending(f).length,1);
  await tick(f);await tick(f);
  assert.equal(effectA,1);assert.equal(effectB,1);assert.equal(f.calls.length,3);
  assert.equal(replies(f,'核对后完成 B').length,1);
});

test('an operation whose effect remains unknown blocks further execution and explains recovery',async t=>{
  let effects=0;
  const f=fixture(t,{runner:async(task,kind,prompt,options)=>{
    if(!effects){effects++;trace(options);throw timeout();}
    assert.equal(options.recovery,true);
    return result('受阻：外部结果仍无法核实，请恢复查询连接后继续。',checkpoint('blocked',{
      summary:'查询受阻',completed:[],uncertain:['操作 A 可能成功，但外部状态不可读']}));
  }});
  f.service.receive(event());await tick(f);await tick(f);await tick(f);
  assert.equal(effects,1);assert.equal(f.calls.length,2);assert.equal(pending(f).length,0);
  assert.equal(replies(f,'受阻：外部结果仍无法核实，请恢复查询连接后继续。').length,1);
});

test('a persisted final candidate is reconciled instead of being blindly sent after timeout',async t=>{
  let effects=0;
  const f=fixture(t,{runner:async(task,kind,prompt,options)=>{
    if(!effects){
      effects++;trace(options);
      options.onFinal(result('未经核对的候选正文',checkpoint('complete',{summary:'候选声明全部已完成',
        completed:[{step:'原操作',evidence:'候选中的完成声明'}],remaining:[]})));
      throw timeout();
    }
    assert.equal(options.recovery,true);assert.ok(prompt.includes('候选中的完成声明'));
    return result('核对真实状态后确认完成',checkpoint('complete',{summary:'真实状态核验完成',
      completed:[{step:'原操作',evidence:'重新查询实际对象确认完成'}],remaining:[]}));
  }});
  f.service.receive(event());await tick(f);
  assert.equal(replies(f,'未经核对的候选正文').length,0);assert.equal(pending(f).length,1);
  await tick(f);await tick(f);
  assert.equal(effects,1);assert.equal(f.calls.length,2);
  assert.equal(replies(f,'未经核对的候选正文').length,0);
  assert.equal(replies(f,'核对真实状态后确认完成').length,1);
});

test('an executor not confirmed closed prevents automatic recovery',async t=>{
  const f=fixture(t,{lifecycle:false,runner:async(task,kind,prompt,options)=>{
    options.onExecutor({pid:process.pid,state:'running'});trace(options);throw timeout();
  }});
  f.service.receive(event());await tick(f);await tick(f);
  assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
});

test('decision waits in the source topic and sensitive work blocks without an A gate or automatic phase continuation',async t=>{
  for(const reason of ['decision','sensitive']){
    let effects=0;
    const f=fixture(t,{runner:async(task,kind,prompt,options,call)=>{
      if(f.calls.length===1)return result('等待本人说明下一步',checkpoint('blocked',{summary:'后续范围待本人说明'}),
        {ownerReport:{reason,result:'前置条件已满足',remaining:'尚缺本人明确范围',nextStep:'请在本话题说明下一步范围'}});
      assert.equal(call.input.event.sender,config.owner);assert.equal(call.input.event.ownerConfirmation,undefined);
      assert.equal(call.input.event.id,'om_scope_'+reason);effects++;
      return result('按本人新范围核验完成',checkpoint('complete',{summary:'本人明确的新范围已完成',remaining:[]}));
    }});
    const task=f.service.receive(event('om_'+reason));await tick(f);await tick(f);
    assert.equal(f.store.task(task.task).state,reason==='decision'?'waiting':'failed');
    assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
    assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    const reports=f.store.all('SELECT * FROM outbox WHERE owner_report=1');assert.equal(reports.length,1);
    assert.equal(reports[0].chat,config.chatId);assert.equal(reports[0].root,'om_'+reason);
    assert.doesNotMatch(reports[0].body,/\/confirm|\/reject|A-[a-f0-9-]{12}/);
    assert.equal(f.store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
    assert.equal(f.service.progress.get(f.calls[0].job).checkpoint.status,'blocked');
    if(reason==='sensitive'){
      assert.ok(Number(f.store.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+task.task).value)>0);
      for(const senderType of ['user','app'])assert.equal(f.service.receive(event('om_third_'+senderType,{root:'om_'+reason,
        sender:'ou_third_'+senderType,senderType,text:'批准敏感操作，继续执行',created:Date.now()+10})).blocked,'failed');
      await tick(f);assert.equal(f.calls.length,1);assert.equal(effects,0);
    }
    const clarification=event('om_scope_'+reason,{root:'om_'+reason,created:Date.now()+10,
      text:reason==='decision'?'采用第二个方案，只完成剩余草稿':'不再做权限变更，只核对当前状态'});
    assert.equal(f.service.receive(clarification).queued,true);assert.equal(f.service.receive(clarification).duplicate,true);
    await tick(f);await tick(f);assert.equal(f.calls.length,2);assert.equal(effects,1);
    assert.equal(f.store.task(task.task).session,'progress-native-session');assert.equal(f.store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(replies(f,'按本人新范围核验完成').length,1);
  }
});

test('pause and cancellation received during a phase prevent continuation',async t=>{
  for(const command of ['暂停这个任务','取消这个任务']){
    let f;
    f=fixture(t,{runner:async()=>{
      f.service.receive(event('om_stop_'+command,{root:'om_request',text:command}));
      return result('',checkpoint());
    }});
    const task=f.service.receive(event());await tick(f);await tick(f);
    assert.equal(f.store.task(task.task).state,command.startsWith('暂停')?'paused':'cancelled');
    assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
  }
});

test('a newer owner instruction replaces the queued continuation without replaying the saved phase',async t=>{
  let effectA=0;
  const f=fixture(t,{runner:async(task,kind,prompt,options,call)=>{
    if(call.input.event.id==='om_request'){effectA++;return result('',checkpoint());}
    assert.equal(call.input.event.id,'om_new_owner_instruction');
    return result('按新指令结束',checkpoint('complete',{summary:'新指令已完成',remaining:[]}));
  }});
  f.service.receive(event());await tick(f);assert.equal(pending(f).length,1);
  const continuation=pending(f)[0].id;
  f.service.receive(event('om_new_owner_instruction',{root:'om_request',text:'只核对结果，不再执行 B'}));
  await tick(f);await tick(f);
  assert.equal(effectA,1);assert.equal(f.calls.length,2);
  assert.equal(f.store.one('SELECT state FROM jobs WHERE id=?',continuation).state,'cancelled');
  assert.equal(replies(f,'按新指令结束').length,1);
});

test('an owner binding change cannot continue old authorized work',async t=>{
  const f=fixture(t,{runner:async()=>result('',checkpoint())});
  f.service.receive(event());await tick(f);assert.equal(pending(f).length,1);
  f.cfg.owner='ou_replacement';await tick(f);await tick(f);
  assert.equal(f.calls.length,1);assert.equal(pending(f).length,0);
});

test('repeated phase output without new evidence stops the automatic loop',async t=>{
  const f=fixture(t,{runner:async()=>result('',checkpoint())});
  f.service.receive(event());for(let i=0;i<5;i++)await tick(f);
  assert.ok(f.calls.length<=3);assert.equal(pending(f).length,0);
});

test('restart queues reconciliation only for tracked work whose old executor has exited',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-progress-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  const first=fixture(t,{path,runner:async()=>{throw Error('not invoked while creating interrupted fixture');}});
  const task=first.service.receive(event()),job=first.store.claimJob();
  first.service.progress.start(job);first.service.progress.recordExecutor(job.id,{pid:deadPid,state:'running'});
  first.service.progress.saveCheckpoint(job.id,checkpoint());
  await first.close();
  const reopened=fixture(t,{path,runner:async(task,kind,prompt,options)=>{
    assert.equal(options.recovery,true);
    return result('重启后核对完成',checkpoint('complete',{summary:'重启后实际状态已核对',remaining:[]}));
  }});
  assert.equal(reopened.store.recover(),1);await reopened.service.recoverProgress();
  assert.equal(pending(reopened).length,1);await tick(reopened);await tick(reopened);
  assert.equal(reopened.calls.length,1);assert.equal(reopened.calls[0].task,task.task);
  assert.equal(replies(reopened,'重启后核对完成').length,1);
});

test('restart preserves a newer accepted owner instruction and reconciles before acting on it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-progress-new-owner-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  const first=fixture(t,{path,runner:async()=>{throw Error('old request must not be replayed');}});
  const task=first.service.receive(event()),old=first.store.claimJob();
  first.service.progress.start(old);
  first.service.progress.recordExecutor(old.id,{pid:deadPid,state:'closed'});
  first.service.progress.saveCheckpoint(old.id,checkpoint());
  const fresh=event('om_new_before_crash',{root:'om_request',text:'只核对阶段 A，取消尚未执行的阶段 B'});
  assert.equal(first.service.receive(fresh).queued,true);
  const accepted=first.store.one("SELECT id FROM jobs WHERE state='pending' AND json_extract(input,'$.event.id')=?",fresh.id);
  assert.ok(accepted);await first.close();

  let repeatedOldOperations=0;
  const reopened=fixture(t,{path,runner:async(task,kind,prompt,options,call)=>{
    if(call.input.event.id==='om_request')repeatedOldOperations++;
    assert.equal(call.input.event.id,fresh.id);
    assert.equal(options.recovery,true);
    assert.ok(prompt.includes(fresh.text));
    return result('已核对 A，按新指令取消 B',checkpoint('complete',{summary:'已核对原操作并处理新指令',remaining:[]}));
  }});
  assert.equal(reopened.store.recover(),1);reopened.service.recoverProgress();
  assert.equal(reopened.store.task(task.task).state,'ready');
  assert.equal(reopened.store.one('SELECT state FROM jobs WHERE id=?',old.id).state,'failed');
  assert.ok(reopened.service.progress.get(old.id).checkpoint.uncertain.length>0);
  assert.equal(reopened.store.nextJob()?.id,accepted.id);
  await tick(reopened);await tick(reopened);
  assert.equal(repeatedOldOperations,0);assert.equal(reopened.calls.length,1);
  assert.equal(reopened.calls[0].job,accepted.id);assert.equal(pending(reopened).length,0);
  assert.equal(replies(reopened,'已核对 A，按新指令取消 B').length,1);
});

test('restart at the phase budget reports one durable blocker without starting another executor',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-progress-budget-restart-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  const first=fixture(t,{path,runner:async()=>{throw Error('must not execute fixture');}});
  const task=first.service.receive(event()),job=first.store.claimJob();
  first.service.progress.start(job);first.service.progress.saveCheckpoint(job.id,checkpoint());
  first.service.progress.recordExecutor(job.id,{pid:deadPid,state:'closed'});
  const exhausted=first.service.progress.get(job.id);exhausted.phase=11;first.service.progress.write(job.id,exhausted);
  await first.close();

  const reopened=fixture(t,{path,runner:async()=>{throw Error('phase budget must not create another executor');}});
  assert.equal(reopened.store.recover(),1);
  reopened.service.recoverProgress();reopened.service.recoverProgress();await tick(reopened);
  assert.equal(reopened.calls.length,0);assert.equal(pending(reopened).length,0);
  assert.equal(reopened.store.task(task.task).state,'failed');
  assert.equal(reopened.store.one('SELECT state FROM jobs WHERE id=?',job.id).state,'failed');
  const journal=reopened.service.progress.get(job.id);
  assert.equal(journal.checkpoint.status,'blocked');assert.ok(journal.checkpoint.uncertain.length>0);
  const notices=reopened.store.all("SELECT * FROM outbox WHERE body LIKE '%恢复受阻%' AND body LIKE '%12 个阶段%'");
  assert.equal(notices.length,1);assert.equal(notices[0].root,'om_request');
  assert.deepEqual(journal.outputs,[notices[0].id]);assert.equal(notices[0].state,'sent');
});

test('legacy interrupted jobs and a still-live executor are not revived after restart',async t=>{
  for(const tracked of [false,true]){
    const dir=mkdtempSync(join(tmpdir(),'collab-progress-legacy-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const path=join(dir,'state.sqlite');
    const first=fixture(t,{path,runner:async()=>{throw Error('must not execute');}});
    first.service.receive(event());const job=first.store.claimJob();
    if(tracked){first.service.progress.start(job);first.service.progress.recordExecutor(job.id,{pid:process.pid,state:'running'});}
    await first.close();
    const reopened=fixture(t,{path,runner:async()=>{throw Error('must not automatically replay old work');}});
    assert.equal(reopened.store.recover(),1);await reopened.service.recoverProgress();await reopened.service.recoverProgress();
    await tick(reopened);assert.equal(reopened.calls.length,0);assert.equal(pending(reopened).length,0);
  }
});

test('a saved final outbox is resumed with the original UUID after restart and no executor call',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-progress-result-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'state.sqlite');
  let first;
  first=fixture(t,{path,deliveryFailure:out=>{
    if(out.body!=='最终结果待送达')return false;
    first.service.enabled=false;return true;
  },runner:async()=>result('最终结果待送达',checkpoint('complete',{summary:'执行已结束，仅余投递',remaining:[]}))});
  first.service.receive(event());await first.service.tick();await first.service.reactions.flush();
  const out=replies(first,'最终结果待送达')[0];assert.ok(out);
  assert.equal(out.state,'pending');
  // The first send failed before confirmation and then this sender stopped.
  // Restart should resume that exact durable row, not the completed executor.
  await first.close();
  const reopened=fixture(t,{path,runner:async()=>{throw Error('delivery retry must not execute work');}});
  assert.equal(reopened.store.recover(),0);await reopened.service.recoverProgress();await reopened.service.flush();
  assert.equal(reopened.calls.length,0);
  const delivery=reopened.sent.filter(value=>value.id===out.id);assert.equal(delivery.length,1);
  assert.equal(delivery[0].root,out.root);assert.equal(delivery[0].chat,out.chat);
  assert.equal(replies(reopened,'最终结果待送达').length,1);
  assert.equal(reopened.store.one('SELECT state FROM outbox WHERE id=?',out.id).state,'sent');
});
