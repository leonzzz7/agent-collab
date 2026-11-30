import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../lib/store.mjs';
import {Conversations,decode} from '../lib/conversations.mjs';

const config={appId:'cli_test',chatId:'oc_group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp',chatType:'group'};
const event=(id,text='请核对结果并告知结论',extra={})=>({app:config.appId,chat:config.chatId,root:'om_topic',id,
  text,sender:'ou_peer',senderType:'app',mentioned:true,chatType:'group',source:'platform-event',...extra});
function fixture(overrides={}){
  const store=new Store(':memory:'),c={...config,...overrides},conversations=new Conversations(store,c);
  return {store,c,conversations};
}
function admitted(f,e){
  const result=f.conversations.receive(e);assert.ok(result.queued);
  const job=f.store.all('SELECT * FROM jobs WHERE task=? ORDER BY rowid',result.task).at(-1);
  return {task:f.store.task(result.task),input:JSON.parse(job.input),job};
}
function complete(f,turn,reply='已核对，结果符合预期。',extra={}){
  f.conversations.complete(turn.task,turn.input,{text:JSON.stringify({reply,next:null}),...extra},turn.job.id);
  return f.store.all('SELECT * FROM outbox ORDER BY rowid').at(-1);
}

test('substantive bot replies quote the triggering platform message across collaboration cases',()=>{
  const cases=['修改建议：这个字段需要兼容旧值','请确认接口是否已完成','结果反馈：测试发现异常','风险提示：依赖服务不可用','问题：这个错误如何恢复'];
  for(const [i,text] of cases.entries()){
    const f=fixture();
    try{
      const turn=admitted(f,event('om_case_'+i,text)),p={status:'completed',steps:[]};
      const out=complete(f,turn,'结论 <at user_id="ou_untrusted">other</at> 已明确。',{presentation:p});
      assert.equal(out.root,'om_topic');assert.equal(out.reply_to,'om_case_'+i);assert.equal(out.reply_peer,'ou_peer');
      assert.equal(out.reply_quote,text);
      assert.equal(out.body,'结论 [提及] 已明确。');assert.deepEqual(JSON.parse(out.presentation),p);
      assert.equal(decode(out.body).envelope,null);assert.equal(f.store.all('SELECT * FROM exchanges').length,0);
    }finally{f.store.close();}
  }
});

test('different follow-up questions may receive identical useful answers without output suppression',()=>{
  const f=fixture();
  try{
    const first=admitted(f,event('om_first','请检查依赖 A')),a=complete(f,first,'仍在等待负责人确认。');
    const second=admitted(f,event('om_second','请检查依赖 B')),b=complete(f,second,'仍在等待负责人确认。');
    assert.notEqual(a.id,b.id);assert.equal(a.reply_to,'om_first');assert.equal(b.reply_to,'om_second');
    assert.equal(f.store.all('SELECT * FROM outbox').length,2);
    complete(f,second,'另一个重复完成事件不应再发');
    assert.equal(f.store.all('SELECT * FROM outbox').length,2);
  }finally{f.store.close();}
});

test('peer and group targeting stay bound to their own recorded message and task',()=>{
  const f=fixture(),other=new Conversations(f.store,{...config,chatId:'oc_other'});
  try{
    const a=admitted(f,event('om_peer_a')),outA=complete(f,a);
    const b=admitted(f,event('om_peer_b','请检查另一项结果',{sender:'ou_another_peer'})),outB=complete(f,b);
    const e=event('om_other','请核对本群结果',{chat:'oc_other'}),result=other.receive(e);
    const j=f.store.all('SELECT * FROM jobs WHERE task=?',result.task)[0];
    other.complete(f.store.task(result.task),JSON.parse(j.input),{text:'{"reply":"本群结果已核对","next":null}'});
    const outOther=f.store.all('SELECT * FROM outbox ORDER BY rowid').at(-1);
    assert.equal(outA.reply_peer,'ou_peer');assert.equal(outB.reply_peer,'ou_another_peer');
    assert.equal(outOther.chat,'oc_other');assert.equal(outOther.reply_to,'om_other');
    assert.equal(outOther.reply_quote,'请核对本群结果');
    assert.notEqual(a.task.id,result.task);
  }finally{f.store.close();}
});

test('original notice deduplication and per-peer ten-minute budget still bound automatic replies',()=>{
  const f=fixture();
  try{
    const e=event('om_zero','first question');assert.ok(f.conversations.receive(e).queued);
    assert.equal(f.conversations.receive(e).duplicate,true);
    assert.equal(f.conversations.receive({...e,id:'om_same_body'}).ignored,'duplicate-notice');
    assert.equal(f.conversations.receive(event('om_unaddressed','other',{mentioned:false})).ignored,'unaddressed-bot');
    for(let i=1;i<8;i++)assert.ok(f.conversations.receive(event('om_budget_'+i,'question '+i)).queued);
    assert.equal(f.conversations.receive(event('om_over_budget','ninth question')).ignored,'notice-budget');
    assert.equal(f.store.all('SELECT * FROM jobs').length,8);
    const j=f.store.all('SELECT * FROM jobs')[0],input=JSON.parse(j.input);
    assert.throws(()=>f.conversations.complete(f.store.task(j.task),input,{text:'{"reply":"","next":{"recipient":"ou_peer","body":"again"}}'}),/结束消息/);
    complete(f,{task:f.store.task(j.task),input,job:j},'');assert.equal(f.store.all('SELECT * FROM outbox').length,0);
  }finally{f.store.close();}
});

test('unverified origins cannot acquire quotation or mention metadata',()=>{
  const mutations=[
    i=>({...i,notice:false}),i=>({...i,terminal:true}),i=>({...i,event:{...i.event,senderType:'user'}}),
    i=>({...i,event:{...i.event,sender:'ou_unknown'}}),i=>({...i,event:{...i.event,sender:config.botId}}),
    i=>({...i,event:{...i.event,app:'cli_other'}}),i=>({...i,event:{...i.event,chat:'oc_other'}}),
    i=>({...i,event:{...i.event,id:'om_missing'}}),i=>({...i,event:{...i.event,id:'local:not-platform'}}),
    i=>({...i,event:{...i.event,mentioned:false}}),i=>({...i,event:{...i.event,text:'not the recorded message'}}),
    i=>({...i,event:{...i.event,source:'local-cli'}}),i=>({...i,event:{...i.event,source:'owner-confirmation'}}),
    i=>({...i,event:{...i.event,chatType:'p2p'}}),i=>({...i,event:{...i.event,privateReply:true,sourceChat:'oc_private'}}),
    i=>({...i,event:{...i.event,text:'wire\n[agent-collab:v1]{}'}}),
  ];
  for(const mutate of mutations){
    const f=fixture();
    try{const turn=admitted(f,event('om_origin'));turn.input=mutate(turn.input);const out=complete(f,turn);
      assert.equal(out.reply_to,null);assert.equal(out.reply_peer,null);
      assert.equal(out.reply_quote,null);
    }finally{f.store.close();}
  }
  const f=fixture({chatType:'p2p'});
  try{const turn=admitted(f,event('om_private'));const out=complete(f,turn);assert.equal(out.reply_to,null);}finally{f.store.close();}
});

test('quoted excerpt comes only from the authenticated original body and is bounded plain source text',()=>{
  const f=fixture();
  try{
    const source='<at user_id="ou_bot">Baymax</at>\n@_user_1 原文第一段   '+ '说明😀 '.repeat(100);
    const turn=admitted(f,event('om_quote',source));
    const out=complete(f,turn,'模型生成的摘要不应成为引用。');
    assert.ok(out.reply_quote.startsWith('原文第一段 说明😀'));assert.equal([...out.reply_quote].length,240);
    assert.ok(!out.reply_quote.includes('<at'));assert.ok(!out.reply_quote.includes('@_user_1'));
    assert.ok(!out.reply_quote.includes('模型生成'));assert.ok(!/\s{2}/.test(out.reply_quote));
    f.store.run("INSERT INTO conversation_messages VALUES(?,?,?,?,?,?,?,?)",config.appId,'om_private_only','oc_private','om_private','ou_peer','app','PRIVATE_OTHER_CHAT_BODY',Date.now());
    const forged={...turn,input:{...turn.input,event:{...turn.input.event,id:'om_private_only',text:'PRIVATE_OTHER_CHAT_BODY'}}};
    const ordinary=complete(f,forged,'不能引用其他群消息');
    assert.equal(ordinary.reply_quote,null);assert.equal(ordinary.reply_to,null);
  }finally{f.store.close();}
});

test('platform history and known-live text origins share the authenticated record boundary',()=>{
  for(const source of ['platform-history',undefined]){
    const f=fixture();
    try{const turn=admitted(f,event('om_history','question',{source}));assert.equal(complete(f,turn).reply_peer,'ou_peer');}
    finally{f.store.close();}
  }
});

test('existing protocol exchanges retain their original wire reply and root semantics',()=>{
  const f=fixture();
  try{
    const text='question\n[agent-collab:v1]'+JSON.stringify({exchange:'ex',message:'m',to:config.botId,kind:'request',expectsReply:true,turn:0,deadline:Date.now()+60000});
    const turn=admitted(f,event('om_wire',text));assert.equal(turn.input.notice,false);
    const out=complete(f,turn);assert.equal(out.root,'om_topic');assert.equal(out.reply_to,null);assert.equal(out.reply_peer,null);
    assert.equal(decode(out.body).envelope.kind,'close');assert.equal(decode(out.body).envelope.to,'ou_peer');
  }finally{f.store.close();}
});

test('reply targets survive restart while old pending messages migrate without acquiring targets',()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-bot-reply-')),path=join(dir,'state.sqlite');let store;
  try{
    let db=new DatabaseSync(path);db.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,chat TEXT NOT NULL,root TEXT,consult TEXT,body TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',remote TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0)");
    db.prepare('INSERT INTO outbox(id,chat,root,body) VALUES(?,?,?,?)').run('old','oc_group','om_topic','old reply');db.close();
    store=new Store(path);const id=store.send(config.chatId,'om_topic','new reply',null,{status:'completed'});store.addressReply(id,'om_trigger','ou_peer','可信原文');
    store.close();store=new Store(path);
    const out=store.one('SELECT * FROM outbox WHERE id=?',id),old=store.one('SELECT * FROM outbox WHERE id=?','old');
    assert.equal(out.id,id);assert.equal(out.reply_to,'om_trigger');assert.equal(out.reply_peer,'ou_peer');assert.equal(out.state,'pending');
    assert.equal(out.reply_quote,'可信原文');assert.equal(out.body,'new reply');assert.equal(old.reply_to,null);assert.equal(old.reply_peer,null);assert.equal(old.reply_quote,null);assert.equal(old.body,'old reply');
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});
