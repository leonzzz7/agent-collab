import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../lib/store.mjs';
import {Conversations} from '../lib/conversations.mjs';
import {OwnerConfirmations} from '../lib/owner-confirmations.mjs';
import {OwnerReports} from '../lib/owner-reports.mjs';
import {Feishu} from '../lib/feishu.mjs';

const config={appId:'cli_test',chatId:'oc_source',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
const report={reason:'progress',result:'依赖检查已完成。',remaining:'还需核对后续条件。',nextStep:'建议继续原任务中的校验。'};
function fixture({c={},member=async()=>true,path=':memory:'}={}){
  const s=new Store(path),cfg={...config,...c},conversations=new Conversations(s,cfg),confirmations=new OwnerConfirmations(s,cfg);
  const owner=new OwnerReports(s,cfg,confirmations,{ownerMember:member});
  const task=s.createTask({title:'原任务',project:'/tmp',runtime:'codex',owner:cfg.owner});
  s.run('INSERT INTO conversations VALUES(?,?,?,?)',cfg.appId,cfg.chatId,'om_source',task.id);
  s.run('UPDATE tasks SET session=? WHERE id=?','original-session',task.id);
  conversations.record({app:cfg.appId,chat:cfg.chatId,id:'om_source',sender:cfg.owner,senderType:'user'},'om_source','原始人类任务指令');
  conversations.record({app:cfg.appId,chat:cfg.chatId,id:'om_peer_result',sender:'ou_peer',senderType:'app'},'om_source','公开结论');
  s.run('INSERT INTO exchanges VALUES(?,?,?,?,?,?,?,?,?,?,?)',cfg.appId,cfg.chatId,'om_source','ex','ou_peer','open','request','om_peer_result',1,Date.now()+60000,'hash');
  s.run("INSERT INTO conversation_deliveries(app,outbox,chat,root,exchange_id,peer,delivery,remote,remote_chat,target_root) VALUES(?,?,?,?,?,?,'cross-group',?,?,?)",cfg.appId,'test-link',cfg.chatId,'om_source','ex','ou_peer','om_remote_request','oc_target','om_target');
  const input={event:{id:'om_peer_result',app:cfg.appId,chat:cfg.chatId,sender:'ou_peer',senderType:'app',source:'cross-group-result',sourceChat:'oc_target'},replyRoot:'om_source',
    consultationResult:{chat:'oc_target',root:'om_target',message:'om_peer_result',sender:'ou_peer',text:'公开结论',exchange:'ex',partial:false}};
  return {s,c:cfg,conversations,confirmations,owner,task:s.task(task.id),input};
}
test('Baymax reports keep the result, remaining condition and decision together',t=>{
  const {owner,s}=fixture({c:{replyTone:'baymax'}});
  t.after(()=>s.close());
  const text=owner.body({...report,reason:'sensitive'});
  assert.ok(text.startsWith(report.result));
  assert.ok(text.includes(report.remaining));assert.ok(text.endsWith(report.nextStep));
  assert.match(text,/这一步等你决定/);assert.doesNotMatch(text,/●|\/confirm/);
});

async function queue(f,value=report,input=f.input){const p=await f.owner.prepare(f.task,input,value);return f.s.tx(()=>f.owner.queue(f.task,input,value,p));}

test('owner report is a separate fixed-recipient delivery in the original task topic',async()=>{
  const f=fixture();try{
    const r=await queue(f),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(out.chat,'oc_source');assert.equal(out.root,'om_source');assert.equal(out.owner_report,1);
    assert.equal(out.reply_peer,null);assert.equal(out.reply_to,null);assert.equal(out.reply_quote,null);
    assert.equal(f.s.all('SELECT * FROM exchanges').length,1);assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.s.task(f.task.id).state,'ready');assert.ok(out.body.includes(report.result));
  }finally{f.s.close();}
});

test('private task and unknown group membership use private delivery before any send',async()=>{
  for(const options of [{c:{chatId:'oc_private',chatType:'p2p'}},{member:async()=>null},{member:async()=>{throw Error('unavailable');}}]){
    const f=fixture(options);try{
      const r=await queue(f),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      if(f.c.chatType==='p2p'){assert.equal(out.chat,'oc_private');assert.equal(out.receive_id_type,'chat_id');assert.equal(out.root,'om_source');}
      else{assert.equal(out.chat,'ou_owner');assert.equal(out.receive_id_type,'open_id');assert.equal(out.root,null);}
      assert.equal(out.owner_report,1);
    }finally{f.s.close();}
  }
});

test('unknown source does not guess another task or expose unbound report contents',async()=>{
  const f=fixture();try{
    const value={...report,result:'UNBOUND_PRIVATE_TEXT'},input={...f.input,replyRoot:'om_unknown'};
    const r=await queue(f,value,input),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(out.chat,'ou_owner');assert.equal(out.receive_id_type,'open_id');assert.ok(!out.body.includes(value.result));
    assert.ok(out.body.includes('om_peer_result'));assert.equal(f.s.all('SELECT * FROM jobs').length,0);
  }finally{f.s.close();}
});

test('a bot-only orphan topic is not treated as an original task merely because it has a route',async()=>{
  const f=fixture();try{
    f.s.run("DELETE FROM conversation_messages WHERE sender_type='user'");
    const input={event:{app:config.appId,chat:config.chatId,chatType:'group',id:'om_peer_result',sender:'ou_peer',senderType:'app',source:'platform-event'},replyRoot:'om_source'};
    const r=await queue(f,{...report,result:'UNBOUND_TASK_BODY'},input),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(out.chat,config.owner);assert.equal(out.receive_id_type,'open_id');assert.ok(!out.body.includes('UNBOUND_TASK_BODY'));
    assert.ok(out.body.includes('om_peer_result'));assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
  }finally{f.s.close();}
});

test('a bot notice without a human-origin task is not mislabeled as a third-party result',async()=>{
  const f=fixture();try{
    f.s.run("DELETE FROM conversation_messages WHERE sender_type='user'");
    const input={notice:true,event:{app:config.appId,chat:config.chatId,chatType:'group',id:'om_peer_result',sender:'ou_peer',senderType:'app',mentioned:true,source:'platform-event'},replyRoot:'om_source'};
    const r=await queue(f,{...report,result:'UNBOUND_PRIVATE_TEXT'},input),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(r.channel,'private');assert.equal(out.chat,config.owner);assert.equal(out.receive_id_type,'open_id');
    assert.match(out.body,/机器人发起的协作请求/);assert.match(out.body,/om_peer_result/);
    assert.doesNotMatch(out.body,/第三方结果|未恢复或执行原任务|UNBOUND_PRIVATE_TEXT/);
    assert.equal(f.s.task(f.task.id).state,'ready');assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
  }finally{f.s.close();}
});

test('a bot notice needing owner input preserves the minimal public clarification',async()=>{
  const f=fixture();try{
    f.s.run("DELETE FROM conversation_messages WHERE sender_type='user'");
    const input={notice:true,event:{app:config.appId,chat:config.chatId,chatType:'group',id:'om_peer_result',sender:'ou_peer',senderType:'app',mentioned:true,source:'platform-event'},replyRoot:'om_source'};
    const r=await queue(f,{...report,reason:'decision',result:'PRIVATE_RESULT'},input),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(r.channel,'source-notice');assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_source');
    assert.match(out.body,/协作请求/);assert.doesNotMatch(out.body,/第三方结果|PRIVATE_RESULT|未恢复或继续执行/);
    assert.equal(f.s.task(f.task.id).state,'ready');assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
  }finally{f.s.close();}
});

test('unverified consultation results remain distinct even when notice is also set',async()=>{
  const f=fixture();try{
    const input={...f.input,notice:true,replyRoot:'om_unknown'};
    const r=await queue(f,{...report,result:'PRIVATE_RESULT'},input),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(out.chat,config.owner);assert.match(out.body,/第三方结果.*无法核验/);
    assert.doesNotMatch(out.body,/机器人发起的协作请求|PRIVATE_RESULT/);
    assert.equal(f.s.task(f.task.id).state,'ready');
  }finally{f.s.close();}
});

test('cross-group result needs its exact persisted delivery and intake record, not only a human source route',async()=>{
  for(const mutate of [
    input=>({...input,consultationResult:{...input.consultationResult,exchange:'another'}}),
    input=>({...input,consultationResult:{...input.consultationResult,chat:'oc_other'}}),
    input=>({...input,consultationResult:{...input.consultationResult,sender:'ou_other'}}),
    input=>({...input,consultationResult:{...input.consultationResult,text:'PRIVATE_OTHER_RESULT'}}),
  ]){
    const f=fixture();try{
      const r=await queue(f,report,mutate(f.input)),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      assert.equal(out.chat,config.owner);assert.equal(out.receive_id_type,'open_id');assert.ok(!out.body.includes(report.result));
    }finally{f.s.close();}
  }
});

test('reports require fixed owner, exact structure, stable event, and verified preparation',async()=>{
  const f=fixture();try{
    assert.equal(await f.owner.prepare(f.task,f.input,null),null);assert.equal(f.owner.queue(f.task,f.input,null,null),null);
    await assert.rejects(f.owner.prepare({...f.task,owner:'ou_other'},f.input,report),/身份/);
    await assert.rejects(f.owner.prepare(f.task,f.input,{...report,recipient:'ou_other'}),/格式/);
    await assert.rejects(f.owner.prepare(f.task,{...f.input,event:{}},report),/稳定来源/);
    await assert.rejects(f.owner.prepare(f.task,{...f.input,referenceOnly:true,consultationResult:null},report),/公开参考/);
    const p=await f.owner.prepare(f.task,f.input,report);
    assert.throws(()=>f.owner.queue(f.task,f.input,{...report,result:'changed'},p),/投递方案/);
    assert.throws(()=>f.owner.queue(f.task,f.input,report,{...p}),/投递方案/);
    assert.equal(f.s.all('SELECT * FROM outbox').length,0);
  }finally{f.s.close();}
});

test('report prose cannot add native mention targets or repeat labelled credentials',async()=>{
  const f=fixture();try{
    const value={...report,result:'<at user_id="ou_other">other</at> payload {"token":"NEVER_TOKEN","password":"NEVER_PASSWORD"}'};
    const r=await queue(f,value),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.ok(!out.body.includes('<at'));assert.ok(!out.body.includes('NEVER_TOKEN'));assert.ok(!out.body.includes('NEVER_PASSWORD'));
  }finally{f.s.close();}
});

test('same result report is durable across restart while different decisions are not suppressed',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-owner-report-')),path=join(dir,'state.sqlite');let f;
  try{
    f=fixture({path});const first=await queue(f),task=f.task,input=f.input;
    assert.deepEqual(await queue(f),first);assert.equal(f.s.all('SELECT * FROM outbox').length,1);f.s.close();
    const s=new Store(path),confirmations=new OwnerConfirmations(s,config),owner=new OwnerReports(s,config,confirmations,{ownerMember:async()=>true});
    f={s,c:config,task,input,confirmations,owner};assert.deepEqual(await queue(f),first);
    const next=await queue(f,{...report,reason:'unblocked',result:'新阻塞已解除。'});
    assert.notEqual(next.outbox,first.outbox);assert.equal(s.all('SELECT * FROM outbox').length,2);
  }finally{f?.s.close();rmSync(dir,{recursive:true,force:true});}
});

test('decision waits for natural source-topic information without creating private approvals',async()=>{
  const f=fixture();try{
    f.confirmations.request=()=>{throw Error('retired approval must not be invoked');};
    const stale=[f.s.queue(f.task.id,'execute',{request:'old execute'}),
      f.s.queue(f.task.id,'conversation',{event:{id:'old'},replyRoot:'om_source'}),
      f.s.queue(f.task.id,'conversation',{event:{id:'phase'},replyRoot:'om_source',continuationOf:'old-phase'})];
    const callback=f.s.queue(f.task.id,'conversation',f.input);
    const r=await queue(f,{...report,reason:'decision',nextStep:'请在原话题说明采用哪个接收人。'});
    const out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.equal(r.confirmation,null);assert.equal(r.channel,'topic');
    assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_source');assert.equal(out.owner_report,1);
    assert.equal(f.s.task(f.task.id).state,'waiting');assert.equal(f.s.task(f.task.id).session,'original-session');
    for(const id of stale)assert.equal(f.s.one('SELECT state FROM jobs WHERE id=?',id).state,'cancelled');
    assert.equal(f.s.one('SELECT state FROM jobs WHERE id=?',callback).state,'pending');
    assert.equal(f.s.nextJob()?.id,callback);
    assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.s.one('SELECT value FROM meta WHERE key=?','task:owner-decision:'+f.task.id),undefined);
    assert.equal(f.s.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
  }finally{f.s.close();}
});

test('decision reports remain deduplicated while new substantive information gets its own source notice',async()=>{
  const f=fixture();try{
    const value={...report,reason:'decision',nextStep:'请说明应采用哪一项条件。'};
    const first=await queue(f,value);assert.deepEqual(await queue(f,value),first);
    const secondInput={...f.input,event:{...f.input.event,id:'om_peer_update'},consultationResult:{...f.input.consultationResult,message:'om_peer_update'}};
    f.conversations.record({...secondInput.event,senderType:'app'},'om_source',secondInput.consultationResult.text);
    const changed=await queue(f,{...value,nextStep:'请先补齐新增条件 B。'},secondInput);
    assert.notEqual(changed.outbox,first.outbox);assert.equal(changed.confirmation,null);
    assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.s.all('SELECT * FROM outbox').length,2);
    assert.equal(f.s.task(f.task.id).state,'waiting');assert.equal(f.s.all('SELECT * FROM jobs').length,0);
  }finally{f.s.close();}
});

test('decision and sensitive fallback is a minimal source notice without private details or mentions',async()=>{
  for(const reason of ['decision','sensitive'])for(const member of [async()=>null,async()=>false,async()=>{throw Error('unavailable');}]){
    const f=fixture({member});try{
      const r=await queue(f,{reason,result:'PRIVATE_RESULT',remaining:'PRIVATE_CONDITION',nextStep:'PRIVATE_NEXT_STEP'});
      const out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      assert.equal(r.channel,'source-notice');assert.equal(r.confirmation,null);
      assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_source');assert.equal(out.receive_id_type,'chat_id');
      assert.equal(out.owner_report,0);assert.doesNotMatch(out.body,/PRIVATE_|<at|\/confirm|\/reject|A-[a-f0-9-]{12}/);
      assert.equal(f.s.all('SELECT * FROM outbox').length,1);assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
      assert.equal(f.s.task(f.task.id).state,reason==='sensitive'?'failed':'waiting');
    }finally{f.s.close();}
  }
  for(const root of ['om_unknown','not-a-message']){
    const f=fixture();try{
      const r=await queue(f,{...report,reason:'decision',result:'UNBOUND_PRIVATE_TEXT'},{...f.input,replyRoot:root});
      const out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      assert.equal(out.chat,config.chatId);assert.equal(out.root,root==='om_unknown'?root:null);assert.equal(out.owner_report,0);
      assert.doesNotMatch(out.body,/UNBOUND_PRIVATE_TEXT|<at|\/confirm|\/reject/);
      assert.equal(f.s.task(f.task.id).state,'ready');
    }finally{f.s.close();}
  }
});

test('private source clarification remains in that same private topic with no additional DM',async()=>{
  for(const reason of ['decision','sensitive']){
    const f=fixture({c:{chatId:'oc_private',chatType:'p2p'}});try{
      const r=await queue(f,{...report,reason}),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      assert.equal(r.channel,'source-private');assert.equal(r.confirmation,null);
      assert.equal(out.chat,'oc_private');assert.equal(out.root,'om_source');assert.equal(out.receive_id_type,'chat_id');
      assert.equal(f.s.all('SELECT * FROM outbox').length,1);assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
    }finally{f.s.close();}
  }
});

test('sensitive source report stops execution, preserves evidence, and records a failure boundary',async()=>{
  const f=fixture();try{
    const stale=f.s.queue(f.task.id,'conversation',{event:{id:'old'},replyRoot:'om_source'}),before=Date.now();
    const r=await queue(f,{...report,reason:'sensitive',result:'已核实敏感操作尚未执行'}),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.ok(out.body.includes('已核实敏感操作尚未执行'));assert.equal(r.confirmation,null);
    assert.equal(f.s.task(f.task.id).state,'failed');assert.equal(f.s.one('SELECT state FROM jobs WHERE id=?',stale).state,'cancelled');
    const cutoff=Number(f.s.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+f.task.id).value);
    assert.ok(cutoff>=before&&cutoff<=Date.now());assert.equal(f.s.nextJob(),undefined);
    assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(f.s.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
  }finally{f.s.close();}
});

test('legacy approval instructions are rendered as source-topic clarification without changing the model report',async()=>{
  const f=fixture();try{
    const value={...report,reason:'decision',nextStep:'请在私聊处理 /confirm A-e22ea398-a3e 或 /reject A-e22ea398-a3e。'};
    const original=structuredClone(value),r=await queue(f,value),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
    assert.match(out.body,/原话题.*信息/);assert.doesNotMatch(out.body,/\/confirm|\/reject|A-e22ea398-a3e|私聊处理/);
    assert.deepEqual(value,original);assert.equal(r.confirmation,null);
    const long=await queue(f,{reason:'decision',result:'x'.repeat(2000),remaining:'y'.repeat(2000),nextStep:'z'.repeat(2000)});
    assert.equal(f.s.one('SELECT body FROM outbox WHERE id=?',long.outbox).body.length>5800,true);
    assert.equal(f.s.all('SELECT * FROM owner_confirmations').length,0);
  }finally{f.s.close();}
});

test('natural-language private approval instructions also remain in the original topic',async()=>{
  for(const reason of ['decision','sensitive'])for(const nextStep of ['请去私聊确认后继续。','请在私信里确认处理范围。']){
    const f=fixture();try{
      const value={...report,reason,nextStep},original=structuredClone(value);
      const r=await queue(f,value),out=f.s.one('SELECT * FROM outbox WHERE id=?',r.outbox);
      assert.equal(out.chat,config.chatId);assert.equal(out.root,'om_source');
      assert.match(out.body,/下一步建议：请在原话题/);assert.doesNotMatch(out.body,/私聊|私信|\/confirm|\/reject/);
      assert.deepEqual(value,original);assert.equal(r.confirmation,null);
      assert.equal(f.s.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
    }finally{f.s.close();}
  }
});

test('retired approval sync never sends old A reminders or changes a running task',async()=>{
  const f=fixture();try{
    const oldOut=f.s.sendDirect(config.owner,'Old confirmation A-12345678-123');
    f.s.run('INSERT INTO owner_confirmations(id,task,root,owner,scope,digest,state,outbox,created,mode) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'A-12345678-123',f.task.id,'om_source',config.owner,'PRIVATE_COMMAND','old-digest','pending',oldOut,Date.now(),'native');
    f.s.run("UPDATE tasks SET state='ready' WHERE id=?",f.task.id);const j=f.s.queue(f.task.id,'conversation',f.input);f.s.run("UPDATE jobs SET state='running' WHERE id=?",j);
    const before=f.s.all('SELECT * FROM outbox');
    await f.owner.syncPendingConfirmations();await f.owner.syncPendingConfirmations();
    assert.deepEqual(f.s.all('SELECT * FROM outbox'),before);
    assert.equal(f.s.task(f.task.id).state,'ready');assert.equal(f.s.one('SELECT state FROM jobs WHERE id=?',j).state,'running');
  }finally{f.s.close();}
});

function adapter(c=config){const f=Object.create(Feishu.prototype),calls=[];f.config=c;f.client={im:{message:{reply:async request=>{calls.push(request);return {code:0,data:{message_id:'om_sent'}};},create:async request=>{calls.push(request);return {code:0,data:{message_id:'om_sent',chat_id:'oc_owner_dm'}};}}}};return {f,calls};}
test('transport owner reports cannot impersonate a peer or select arbitrary recipients',async()=>{
  const {f,calls}=adapter();const out={id:'same-uuid',chat:'oc_source',root:'om_source',body:'结果 <at user_id="ou_bad">bad</at>',owner_report:1};
  await f.send(out);const body=JSON.parse(calls[0].data.content).body.elements[0].content;
  assert.ok(body.includes('<at id=ou_owner></at>'));assert.ok(!body.includes('<at user_id="ou_bad">'));assert.equal(calls[0].data.uuid,'same-uuid');
  for(const change of [{reply_to:'om_peer',reply_peer:'ou_peer',reply_quote:'quote'},{chat:'oc_other'},{chat:'ou_other',receive_id_type:'open_id'}])await assert.rejects(f.send({...out,...change}),/安装者回报/);
  const direct=adapter({...config,chatId:'oc_private',chatType:'p2p'});await direct.f.send({...out,chat:'oc_private'});
  assert.ok(!direct.calls[0].data.content.includes('<at id='));assert.equal(direct.calls[0].data.reply_in_thread,false);
});

test('membership proof is bounded, checks native open_id, and never treats incomplete reads as absence',async()=>{
  const {f}=adapter();const requests=[];
  f.client.request=async request=>{requests.push(request);return request.params.page_token?{code:0,data:{items:[{member_id_type:'open_id',member_id:'ou_owner'}],has_more:false}}:{code:0,data:{items:[],has_more:true,page_token:'next'}};};
  assert.equal(await f.ownerMember('oc_source','ou_owner'),true);assert.equal(requests.length,2);
  assert.ok(requests.every(x=>x.params.member_id_type==='open_id'&&x.timeout===5000));
  f.client.request=async()=>({code:0,data:{items:[],has_more:true,page_token:'same'}});assert.equal(await f.ownerMember('oc_source','ou_owner'),null);
  f.client.request=async()=>({code:0,data:{items:[],has_more:false,trigger_security_conf_limit:true}});assert.equal(await f.ownerMember('oc_source','ou_owner'),null);
  f.client.request=async()=>({code:0,data:{items:[],has_more:false}});assert.equal(await f.ownerMember('oc_source','ou_owner'),false);
  f.client.request=async()=>{throw Error('network');};assert.equal(await f.ownerMember('oc_source','ou_owner'),null);
});
