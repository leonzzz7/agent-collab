import {test} from 'node:test';import assert from 'node:assert/strict';import {Store} from '../lib/store.mjs';import {Service} from '../lib/service.mjs';import {conversationPolicy} from '../lib/execution-policy.mjs';
const c={appId:'cli_test',chatId:'oc_group',owner:'ou_owner',botId:'ou_bot',runtime:'codex',project:'/tmp',executionMode:'owner-autonomy'};
const e=(text,id,extra={})=>({app:c.appId,chat:c.chatId,text,id,sender:'ou_owner',senderType:'user',mentioned:true,...extra});
function setup(){const s=new Store(':memory:');let calls=0;const svc=new Service(s,{send:async()=> 'om_sent'},{...c},async()=>{calls++;return {session:'same',text:JSON.stringify({reply:'Completed authorized work',next:null})};});return {s,svc,calls:()=>calls};}
async function legacyPending({mode='conversation',delivery='sent'}={}){
 const fixture=setup(),{s,svc}=fixture,r=svc.receive(e('work','om_root'));await svc.tick();
 const id='A-123456789abc',outbox=s.sendDirect(c.owner,`Previously persisted confirmation /confirm ${id}`);
 s.run('INSERT INTO owner_confirmations(id,task,root,owner,scope,digest,state,outbox,created,mode,dm_chat) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  id,r.task,'om_root',c.owner,'Previously persisted operation','legacy-digest','pending',outbox,Date.now(),mode,'oc_owner_dm');
 s.run('UPDATE outbox SET state=?,remote=? WHERE id=?',delivery,delivery==='sent'?'om_old_request':null,outbox);
 s.run("UPDATE tasks SET state='waiting_approval' WHERE id=?",r.task);
 return {...fixture,r,approval:s.one('SELECT * FROM owner_confirmations WHERE id=?',id)};
}
test('autonomy is explicit per-installation, not a global policy change',()=>{assert.deepEqual(conversationPolicy({}),{});assert.equal(conversationPolicy({executionMode:'inherit'}).sandbox,'workspace-write');const p=conversationPolicy(c);assert.equal(p.sandbox,'danger-full-access');assert.equal(p.approvalPolicy,'on-request');assert.match(p.developerInstructions,/已移除旧版/);});
test('authorized conversation completes and delivers without a semantic confirmation',async()=>{
 const {s,svc,calls}=setup();try {const r=svc.receive(e('Complete authorized work','root'));await svc.tick();assert.equal(calls(),1);assert.equal(s.task(r.task).session,'same');assert.equal(s.one('SELECT state FROM jobs').state,'done');assert.equal(s.all('SELECT * FROM owner_confirmations').length,0);assert.ok(s.all('SELECT body FROM outbox').some(x=>x.body.includes('Completed authorized work')));} finally{s.close();}
});
test('obsolete confirmation metadata cannot divert a delivered result into a new private gate',async()=>{
 const {s,svc}=setup();try {svc.conversationRunner=async()=>({session:'same',text:JSON.stringify({reply:'Upgrade complete',next:null,confirmation:'Obsolete alpha.14 output'})});svc.receive(e('Upgrade','root'));await svc.tick();assert.equal(s.one('SELECT state FROM jobs').state,'done');assert.equal(s.all('SELECT * FROM owner_confirmations').length,0);assert.ok(s.all('SELECT body FROM outbox').some(x=>x.body.includes('Upgrade complete')));} finally{s.close();}
});
test('old confirmation commands are consumed without executing work for any sender or channel',async()=>{
 const {s,svc,calls,r,approval}=await legacyPending();
 try{
  const before=s.all('SELECT * FROM outbox').length;
  for(const command of ['confirm','reject'])for(const extra of [{chat:'oc_owner_dm',chatType:'p2p'},
   {chat:'oc_owner_dm',chatType:'p2p',sender:'ou_other'},{chat:'oc_owner_dm',chatType:'p2p',senderType:'app'},
   {chat:c.chatId,chatType:'group',root:'om_root'}]){
   assert.equal(svc.receive(e('/'+command+' '+approval.id,'om_retired_'+command+JSON.stringify(extra),extra)).ignored,'confirmation-retired');
  }
  assert.equal(svc.receive(e('/confirm A-abcdef123456','om_unknown',{chat:'oc_owner_dm',chatType:'p2p'})).ignored,'confirmation-retired');
  await svc.tick();assert.equal(calls(),1);assert.equal(s.task(r.task).session,'same');
  assert.equal(s.all('SELECT * FROM jobs').length,1);assert.equal(s.all('SELECT * FROM outbox').length,before);
 }finally{s.close();}
});
test('late confirm or reject cannot revive stopped tasks or carry obsolete authorization into a new job',async()=>{
 for(const state of ['cancelled','paused','failed','uncertain']){
  const {s,svc,r,approval,calls}=await legacyPending();
  try{
   s.run('UPDATE tasks SET state=? WHERE id=?',state,r.task);
   for(const command of ['confirm','reject'])assert.equal(svc.receive(e('/'+command+' '+approval.id,'om_late_'+command,{chat:'oc_owner_dm',chatType:'p2p'})).ignored,'confirmation-retired');
   await svc.tick();assert.equal(s.task(r.task).state,state);assert.equal(calls(),1);
   assert.equal(s.all('SELECT * FROM jobs').length,1);assert.equal(s.one("SELECT id FROM jobs WHERE input LIKE '%owner-confirmation%'"),undefined);
  }finally{s.close();}
 }
});
test('native approval is declined immediately with a deduplicated source notice and no private gate',async()=>{
 const {s,svc}=setup();
 try{
  const task=s.createTask({title:'Native',project:'/tmp',runtime:'codex',owner:c.owner}),ctrl=new AbortController();
  for(let i=0;i<2;i++)assert.deepEqual(await svc.confirmations.native(task,{replyRoot:'om_native'},'item/commandExecution/requestApproval',
   {command:'dangerous-test-only --secret=PRIVATE_NATIVE_SECRET'},ctrl.signal),{decision:'decline'});
  await svc.flush();
  assert.equal(s.all('SELECT * FROM owner_confirmations').length,0);assert.equal(s.all('SELECT * FROM jobs').length,0);
  const notices=s.all('SELECT * FROM outbox');assert.equal(notices.length,1);
  assert.equal(notices[0].chat,c.chatId);assert.equal(notices[0].root,'om_native');assert.equal(notices[0].receive_id_type,'chat_id');
  assert.doesNotMatch(notices[0].body,/PRIVATE_NATIVE_SECRET|dangerous-test-only|\/confirm|\/reject|A-[a-f0-9-]{12}/);
 }finally{s.close();}
});
test('native abort and retirement leave no action that a late confirmation can approve',async()=>{
 const {s,svc,approval,r,calls}=await legacyPending({mode:'native',delivery:'pending'});
 try{
  const ctrl=new AbortController();ctrl.abort();
  assert.deepEqual(await svc.confirmations.native(s.task(r.task),{replyRoot:'om_root'},'item/fileChange/requestApproval',{reason:'test'},ctrl.signal),{decision:'decline'});
  svc.confirmations.interruptNative();
  assert.equal(s.one('SELECT state FROM owner_confirmations WHERE id=?',approval.id).state,'retired');
  assert.equal(s.one('SELECT state FROM outbox WHERE id=?',approval.outbox).state,'cancelled');
  assert.equal(svc.receive(e('/confirm '+approval.id,'om_late',{chat:'oc_owner_dm',chatType:'p2p'})).ignored,'confirmation-retired');
  await svc.tick();assert.equal(calls(),1);assert.equal(s.all('SELECT * FROM jobs').length,1);
 }finally{s.close();}
});
test('retired delivered confirmations keep their audit row but no longer add a private replay source',async()=>{
 const {s,svc,approval}=await legacyPending();
 try{
  svc.confirmations.retirePending();
  assert.equal(s.one('SELECT state FROM owner_confirmations WHERE id=?',approval.id).state,'retired');
  assert.equal(s.one('SELECT state FROM outbox WHERE id=?',approval.outbox).state,'sent');
  assert.equal(svc.receive(e('/confirm '+approval.id,'om_wrongchat',{chat:'oc_other_dm',chatType:'p2p'})).ignored,'confirmation-retired');
  const sources=[];svc.transport.thread=async()=>null;svc.transport.replay=async container=>{sources.push(container);return {complete:true,items:[]};};
  await svc.reconcile();assert.ok(!sources.includes('oc_owner_dm'));assert.ok(!sources.includes('oc_other_dm'));
 }finally{s.close();}
});
test('obsolete request entry points cannot create a fresh gate for repeated or sensitive operations',()=>{
 const {s,svc}=setup();const task=s.createTask({title:'two commands',project:'/tmp',runtime:'codex',owner:c.owner});
 try{
  for(const mode of ['conversation','native','review','decision'])for(let i=0;i<2;i++)assert.equal(svc.confirmations.request(task,'om_root','same operation',{mode}),null);
  assert.equal(s.all('SELECT * FROM owner_confirmations').length,0);assert.equal(s.all('SELECT * FROM outbox').length,0);assert.equal(s.all('SELECT * FROM jobs').length,0);
 }finally{s.close();}
});

test('only the bound human can enable this installation autonomy by private command',()=>{
 const {s,svc}=setup();let saved;svc.persistConfig=c=>{saved=c;};
 assert.equal(svc.receive(e('开启自主执行','bot',{chat:'oc_dm',chatType:'p2p',senderType:'app'})).rejected,'owner-only');
 assert.equal(saved,undefined);assert.equal(svc.receive(e('开启自主执行','human',{chat:'oc_dm',chatType:'p2p'})).configured,true);assert.equal(saved.executionMode,'reviewed-autonomy');
 assert.equal(svc.receive(e('恢复默认执行权限','reset',{chat:'oc_dm',chatType:'p2p'})).configured,true);assert.equal(saved.executionMode,'inherit');s.close();
});
