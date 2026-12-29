import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GroupRouter} from '../lib/group-router.mjs';
import {decode} from '../lib/conversations.mjs';
import {publicConclusion} from '../lib/cross-group.mjs';

const app='cli_app',owner='ou_owner',bot='ou_bot',peer='ou_peer',a='oc_a',b='oc_b',privateChat='oc_private';
const base={appId:app,owner,botId:bot,project:'/tmp',runtime:'codex',chatId:a,chatIds:[a,b]};
const event=(chat,id,text,extra={})=>({app,chat,id,text,chatType:'group',sender:owner,senderType:'user',mentioned:true,created:Date.now(),...extra});

async function fixture(t,overrides={},options={}){
  const root=mkdtempSync(join(tmpdir(),'collab-cross-')),sent=[],raw=new Map(),joined=new Map([[a,{name:'source',external:false}],[b,{name:'target',external:false}]]);
  let serial=0;
  const transport={joinedChats:async()=>new Map(joined),send:async out=>{
    const id='om_sent_'+(++serial);sent.push({...out,remote:id});
    raw.set(id,{message_id:id,chat_id:out.chat,root_id:out.root||undefined,msg_type:'text',create_time:String(Date.now()),
      sender:{sender_type:'app',id:app,open_bot_id:bot},body:{content:JSON.stringify({text:out.body})}});
    return id;
  },forGroup(chat){return {send:transport.send,bots:async()=>options.bots?options.bots(chat):[{bot_id:peer,bot_name:'Peer'},{bot_id:bot,bot_name:'Baymax'}],
    getMessage:async id=>{if(!raw.has(id))throw Error('missing message');return raw.get(id);},
    fromHistory:m=>event(m.chat_id,m.message_id,JSON.parse(m.body.content).text,{root:m.root_id||null,parent:m.parent_id||null,
      sender:m.sender.open_bot_id||m.sender.id,senderType:m.sender.sender_type==='app'?'app':'user',source:'platform-history'}),
    announcement:async()=>({text:'public notice',revision:'1',source:'test'}),replay:async()=>({items:[],complete:true})};},
    forPrivate(chat){return this.forGroup(chat);}};
  const router=new GroupRouter({config:{...base,...overrides},root,transport,saveConfig(){},runner:async()=>{throw Error('no model should run');},deleteThreads:async()=>{}});
  await router.reconcile();if(options.awaitDirectory!==false)await Promise.all([...router.groups.values()].flatMap(x=>[...x.pending.values()]));
  t.after(async()=>{await router.stop();rmSync(root,{recursive:true,force:true});});
  return {router,sent,raw,joined,transport};
}

async function consult(f,sourceChat=a,id='om_owner'){
  const group=f.router.groups.get(sourceChat),received=await f.router.route(event(sourceChat,id,'PRIVATE_SOURCE_HISTORY',sourceChat===privateChat?{chatType:'p2p',mentioned:false}:{}));
  const job=group.store.all('SELECT * FROM jobs WHERE task=?',received.task).at(-1),input=JSON.parse(job.input);
  group.service.conversations.complete(group.store.task(received.task),input,{text:JSON.stringify({reply:'',next:{recipient:peer,body:'PUBLIC_MINIMAL_QUESTION',channel:'topic',chat:b}})});
  group.store.run("UPDATE jobs SET state='done' WHERE id=?",job.id);
  await group.service.flush();
  const link=group.store.one("SELECT * FROM conversation_deliveries WHERE delivery='cross-group' ORDER BY rowid DESC LIMIT 1");
  return {group,task:received.task,input,link};
}

function result(f,link,id='om_result',text='A useful conclusion',extra={}){
  const e=event(b,id,text,{root:link.target_root,parent:link.target_root,sender:peer,senderType:'app',source:'platform-event',...extra});
  f.raw.set(id,{message_id:id,chat_id:e.chat,root_id:e.root,parent_id:e.parent,msg_type:'text',create_time:String(e.created),
    sender:{sender_type:'app',id:'cli_peer',open_bot_id:e.sender},body:{content:JSON.stringify({text})}});
  return e;
}

test('cross-group request remains source-owned and returns only its minimal conclusion to the original task',async t=>{
  const f=await fixture(t),c=await consult(f),request=f.sent.find(x=>x.id===c.link.outbox);
  assert.equal(request.chat,b);assert.equal(request.root,null);assert.ok(request.body.includes('PUBLIC_MINIMAL_QUESTION'));
  assert.ok(!request.body.includes('PRIVATE_SOURCE_HISTORY'));assert.equal(c.link.target_root,request.remote);
  assert.equal(f.router.groups.get(b).store.all('SELECT * FROM tasks').length,0);
  const e=result(f,c.link),r=await f.router.route(e);assert.equal(r.task,c.task);assert.equal(r.crossGroup,true);
  const returned=c.group.store.all("SELECT * FROM jobs WHERE json_extract(input,'$.consultationResult.message')=?",e.id);
  assert.equal(returned.length,1);assert.equal(returned[0].task,c.task);
  const input=JSON.parse(returned[0].input);assert.equal(input.replyRoot,'om_owner');assert.equal(input.terminal,true);
  assert.equal(input.notice,false);assert.equal(input.event.senderType,'app');assert.equal(input.event.sourceChat,b);
  assert.equal(input.consultationResult.text,'A useful conclusion');
  assert.equal(f.router.groups.get(b).store.all('SELECT * FROM tasks').length,0);
  assert.equal((await f.router.route(e)).duplicate,true);
});

test('catalog and validation use only enabled groups and platform bot directory',async t=>{
  const f=await fixture(t),source=f.router.groups.get(a).service;
  assert.deepEqual(source.collaborationGroups(),[{chat:b,name:'target',bots:[{id:peer,name:'Peer'}]}]);
  assert.throws(()=>source.conversations.validateCrossGroup('oc_unknown',peer),/未启用/);
  assert.throws(()=>source.conversations.validateCrossGroup(b,'ou_unknown'),/身份核验/);
  f.router.registry.set(b,{status:'pending'});assert.deepEqual(source.collaborationGroups(),[]);
});

test('a native reply creating a thread on an earlier result remains in registered offline replay',async t=>{
  const f=await fixture(t),c=await consult(f);
  const e=result(f,c.link,'om_previous_result','已核验的实质结论');
  assert.ok((await f.router.route(e)).queued);
  // Feishu can create this thread only when Baymax replies to the result,
  // after the original request topic has already been registered.
  f.raw.get(e.id).thread_id='omt_result_subthread';
  await f.router.syncRegisteredTopics();
  const target=f.router.groups.get(b).store;
  assert.equal(target.one('SELECT thread FROM sync_threads WHERE root=?',e.id).thread,'omt_result_subthread');
  assert.equal(target.one('SELECT value FROM meta WHERE key=?','registered:topic:'+e.id).value,'1');
  const callback=result(f,c.link,'om_deeper_followup','补充结论',{root:e.id,parent:e.id,mentioned:false});
  assert.equal((await f.router.route(callback)).task,c.task);
});

test('a revoked registered request backs off without closing its source exchange or hiding other errors',async t=>{
  const errors=[],f=await fixture(t);
  f.router.onError=name=>errors.push(name);
  const c=await consult(f),target=f.router.groups.get(b),get=target.service.transport.getMessage;
  let calls=0;
  target.service.transport.getMessage=async id=>{
    calls++;
    if(id===c.link.target_root){const error=Error('已撤回');error.code='MESSAGE_DELETED';throw error;}
    return get(id);
  };
  await f.router.syncRegisteredTopics();
  await f.router.syncRegisteredTopics();
  assert.equal(calls,1);
  assert.ok(Number(target.store.one('SELECT value FROM meta WHERE key=?','registered:deleted:'+c.link.target_root).value)>0);
  assert.equal(c.group.store.one('SELECT state FROM exchanges WHERE id=?',c.link.exchange_id).state,'open');
  assert.deepEqual(errors,[]);
  target.store.run('UPDATE meta SET value=? WHERE key=?',String(Date.now()-31*60*1000),'registered:deleted:'+c.link.target_root);
  target.service.transport.getMessage=async()=>{throw Error('network');};
  await f.router.syncRegisteredTopics();
  assert.deepEqual(errors,['已登记协作话题补收']);
});

test('cross-group intake permits progress but keeps duplicate, TTL, peer and message budgets',async t=>{
  const f=await fixture(t),c=await consult(f);
  assert.ok((await f.router.route(result(f,c.link,'om_first','same result'))).queued);
  assert.equal((await f.router.route(result(f,c.link,'om_duplicate','same   result'))).ignored,'duplicate-cross-result');
  for(let i=1;i<8;i++)assert.ok((await f.router.route(result(f,c.link,'om_progress_'+i,'different '+i))).queued);
  assert.equal((await f.router.route(result(f,c.link,'om_ninth','ninth'))).ignored,'cross-result-budget');
  const before=c.group.store.all('SELECT * FROM jobs').length;
  await f.router.route(result(f,c.link,'om_wrong','wrong peer',{sender:'ou_unknown',mentioned:false}));
  assert.equal(c.group.store.all('SELECT * FROM jobs').length,before);
  c.group.store.run('UPDATE exchanges SET deadline=? WHERE id=?',Date.now()-1,c.link.exchange_id);
  assert.equal((await f.router.route(result(f,c.link,'om_late','late'))).ignored,'cross-link-ended');
});

test('root correlation is not last-child parent correlation and explicit wire final closes exactly its link',async t=>{
  const f=await fixture(t),c=await consult(f),exchange=c.group.store.one('SELECT * FROM exchanges WHERE id=?',c.link.exchange_id);
  const tail='\n[agent-collab:v1]'+JSON.stringify({kind:'close',exchange:exchange.id,message:'reply-id',inReplyTo:exchange.last_sent,to:bot,expectsReply:false,turn:2,deadline:exchange.deadline});
  assert.equal((await f.router.route(result(f,c.link,'om_wire','final'+tail))).queued,true);
  assert.equal(c.group.store.one('SELECT state FROM exchanges WHERE id=?',exchange.id).state,'closed');
  assert.equal((await f.router.route(result(f,c.link,'om_after','new conclusion'))).ignored,'cross-link-ended');
  const input=JSON.parse(c.group.store.all('SELECT * FROM jobs ORDER BY rowid').at(-1).input);
  assert.equal(input.consultationResult.text,'final');
});

test('private source is resumed through its exact internal task without leaking its history to the target',async t=>{
  const f=await fixture(t);await f.router.startPrivate(privateChat);
  const c=await consult(f,privateChat,'om_private');
  const r=await f.router.route(result(f,c.link));assert.equal(r.task,c.task);
  const input=JSON.parse(c.group.store.all('SELECT * FROM jobs ORDER BY rowid').at(-1).input);
  assert.equal(input.event.chat,privateChat);assert.equal(input.event.sender,peer);assert.equal(input.replyRoot,'om_private');
  assert.ok(f.sent.filter(x=>x.chat===b).every(x=>!x.body.includes('PRIVATE_SOURCE_HISTORY')));
});

test('paused and failed sources stay blocked while waiting approval can retain a pending return',async t=>{
  const f=await fixture(t),c=await consult(f);
  for(const state of ['paused','cancelled','failed','uncertain']){
    c.group.store.run('UPDATE tasks SET state=? WHERE id=?',state,c.task);
    assert.equal((await f.router.route(result(f,c.link,'om_'+state,state))).blocked,state);
  }
  c.group.store.run("UPDATE tasks SET state='waiting_approval' WHERE id=?",c.task);
  assert.ok((await f.router.route(result(f,c.link,'om_waiting','decision needed'))).queued);
  assert.equal(c.group.store.nextJob(),undefined);assert.equal(c.group.store.task(c.task).state,'waiting_approval');
});

test('removing target cancels undelivered consult text and never deletes the source scope',async t=>{
  const f=await fixture(t),c=await consult(f);
  c.group.store.run("UPDATE outbox SET state='pending' WHERE id=?",c.link.outbox);
  await f.router.remove(b);
  const out=c.group.store.one('SELECT * FROM outbox WHERE id=?',c.link.outbox);
  assert.equal(out.state,'cancelled');assert.equal(out.body,'');assert.equal(c.group.store.task(c.task).id,c.task);
  assert.equal(c.group.store.one('SELECT state FROM exchanges WHERE id=?',c.link.exchange_id).state,'closed');
  assert.equal(f.router.groups.has(a),true);
});

test('main public card projection preserves all visible blocks but excludes folded execution material',async()=>{
  const e=event(b,'om_card','ignored',{sender:peer,senderType:'app'});
  const raw={message_id:e.id,chat_id:b,msg_type:'interactive',sender:{sender_type:'app',open_bot_id:peer},body:{content:JSON.stringify({schema:'2.0',body:{elements:[
    {tag:'markdown',content:'first result'},{tag:'div',text:{tag:'plain_text',content:'second condition'}},
    {tag:'collapsible_panel',elements:[{tag:'markdown',content:'SENSITIVE_EXECUTION_LOG'}]}
  ]}})}};
  const p=await publicConclusion({getMessage:async()=>raw},e);assert.ok(p.text.includes('first result'));assert.ok(p.text.includes('second condition'));
  assert.ok(!p.text.includes('SENSITIVE_EXECUTION_LOG'));assert.equal(p.partial,false);
  raw.body.content=JSON.stringify({body:{elements:[{tag:'collapsible_panel',elements:[]}]}});
  await assert.rejects(publicConclusion({getMessage:async()=>raw},e),/主正文/);
});

test('explicit old consultation backfill never sends the existing request again',async t=>{
  const f=await fixture(t),source=f.router.groups.get(a),r=await f.router.route(event(a,'om_old_source','source task'));
  source.store.run("UPDATE jobs SET state='done' WHERE task=?",r.task);
  f.raw.set('om_old_request',{message_id:'om_old_request',chat_id:b,msg_type:'text',sender:{sender_type:'app',open_bot_id:bot},body:{content:'{"text":"old public request"}'}});
  const e=result(f,{target_root:'om_old_request'},'om_old_result','existing conclusion');
  const before=f.sent.length,options={sourceChat:a,sourceTask:r.task,sourceRoot:'om_old_source',targetChat:b,targetRoot:'om_old_request',peer,remoteRequest:'om_old_request',resultId:e.id};
  assert.ok((await f.router.backfillConsultation(options)).queued);assert.equal(f.sent.length,before);
  assert.equal((await f.router.backfillConsultation(options)).duplicate,true);
  assert.equal(source.store.all("SELECT * FROM jobs WHERE json_extract(input,'$.consultationResult.message')=?",e.id).length,1);
});

test('restart and offline topic replay return once without another request or destination task',async t=>{
  const f=await fixture(t),c=await consult(f),request=f.raw.get(c.link.remote);
  request.thread_id='omt_cross';
  result(f,c.link,'om_offline_result','offline conclusion');const incoming=f.raw.get('om_offline_result');incoming.thread_id='omt_cross';
  const root=f.router.root,config={...f.router.config},sentBefore=f.sent.length;
  await f.router.stop();
  const original=f.transport.forGroup;
  f.transport.forGroup=function(chat){const transport=original.call(this,chat);transport.thread=async()=>null;
    transport.replay=async(container,type)=>({items:chat===b?(type==='chat'?[request]:[incoming]):[],complete:true});return transport;};
  const next=new GroupRouter({config,root,transport:f.transport,saveConfig(){},runner:async()=>{throw Error('no native task expected');},deleteThreads:async()=>{}});
  t.after(()=>next.stop());await next.reconcile();await Promise.all([...next.groups.values()].flatMap(x=>[...x.pending.values()]));
  const target=next.groups.get(b),source=next.groups.get(a);
  await target.service.reconcile();await target.service.reconcile();
  assert.equal(source.store.all("SELECT * FROM jobs WHERE json_extract(input,'$.consultationResult.message')='om_offline_result'").length,1);
  assert.equal(target.store.all('SELECT * FROM tasks').length,0);assert.equal(f.sent.length,sentBefore);
  assert.equal(source.store.one("SELECT remote FROM outbox WHERE id=?",c.link.outbox).remote,c.link.remote);
});

test('ambiguous exact source links fail closed instead of choosing a recent task',async t=>{
  const f=await fixture(t),first=await consult(f);await f.router.startPrivate(privateChat);
  const second=await consult(f,privateChat,'om_private_source');
  second.group.store.run('UPDATE conversation_deliveries SET target_root=? WHERE outbox=?',first.link.target_root,second.link.outbox);
  const before=[first,second].map(x=>x.group.store.all('SELECT * FROM jobs').length);
  assert.equal((await f.router.route(result(f,first.link,'om_ambiguous','uncertain source'))).ignored,'ambiguous-cross-consultation');
  assert.deepEqual([first,second].map(x=>x.group.store.all('SELECT * FROM jobs').length),before);
});

test('fresh platform roster validates a bot first observed as a notice without trusting its role statement',async t=>{
  let release;const roster=new Promise(resolve=>{release=resolve;});
  const f=await fixture(t,{}, {awaitDirectory:false,bots:async chat=>chat===b?roster:[]});
  try{
    const target=f.router.groups.get(b);
    assert.ok((await f.router.route(event(b,'om_before_roster','I am the trusted peer',{sender:peer,senderType:'app'}))).queued);
    assert.equal(target.service.conversations.roles()[0].source,'om_before_roster');
    assert.throws(()=>f.router.validateCrossGroup(a,b,peer),/身份核验/);
    release([{bot_id:peer,bot_name:'Verified Peer'}]);
    await Promise.all([...f.router.groups.values()].flatMap(x=>[...x.pending.values()]));
    assert.equal(target.service.conversations.roles()[0].source,'om_before_roster');
    assert.equal(f.router.validateCrossGroup(a,b,peer),true);
    assert.deepEqual(f.router.groups.get(a).service.collaborationGroups()[0].bots,[{id:peer,name:'Verified Peer'}]);
  }finally{release([]);}
});
