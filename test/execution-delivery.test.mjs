import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {Feishu} from '../lib/feishu.mjs';
import {decode} from '../lib/conversations.mjs';

const base={appId:'cli_test',chatId:'oc_group',botId:'ou_bot',owner:'ou_owner',project:'/tmp',runtime:'codex'};
const presentation={status:'completed',durationMs:1200,steps:[{label:'执行命令',status:'completed',durationMs:100,exitCode:0}],
  stepCount:1,stepsOmitted:0,model:'gpt-test-telemetry',usageScope:'thread',
  usage:{inputTokens:120,cachedInputTokens:40,outputTokens:12,totalTokens:132}};
const event=(c,id)=>({app:c.appId,chat:c.chatId,chatType:c.chatType||'group',id,sender:c.owner,
  senderType:'user',text:'执行已授权的只读校验',mentioned:c.chatType!=='p2p',created:Date.now()});

function transport(config,{fail=false}={}){
  const requests=[],f=Object.create(Feishu.prototype);f.config=config;
  const send=async(method,request)=>{
    requests.push({method,request:structuredClone(request)});
    if(typeof fail==='function'?fail(request):fail)throw Error('uncertain network delivery');
    return {code:0,data:{message_id:'om_delivery_'+requests.length,chat_id:config.chatId}};
  };
  f.client={im:{message:{reply:r=>send('reply',r),create:r=>send('create',r)}}};
  return {requests,send:f.send.bind(f)};
}
async function stop(svc,store){svc.disable();await svc.reactions.stop();store.close();}
const panels=request=>JSON.parse(request.data.content).body.elements.filter(x=>x.tag==='collapsible_panel');

test('result metadata survives SQLite reopen and delivery retry with the same message identity',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-presentation-delivery-')),path=join(dir,'state.sqlite');
  let store,svc;
  try{
    store=new Store(path);const first=transport(base,{fail:r=>r.data.content.includes('校验结果已保存')});
    svc=new Service(store,first,base,async()=>({session:'session-persist',text:'{"reply":"校验结果已保存","next":null}',presentation}));
    const admitted=svc.receive(event(base,'om_request'));await svc.tick();
    const pending=store.one("SELECT * FROM outbox WHERE state='pending' AND presentation IS NOT NULL");
    assert.ok(pending);assert.equal(pending.body,'校验结果已保存');assert.equal(pending.root,'om_request');
    assert.deepEqual(JSON.parse(pending.presentation),presentation);
    assert.equal(store.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'done');
    const firstDelivery=first.requests.filter(x=>x.request.data.uuid===pending.id);assert.equal(firstDelivery.length,1);
    await stop(svc,store);svc=null;store=null;

    store=new Store(path);const second=transport(base);let executions=0;
    svc=new Service(store,second,base,async()=>{executions++;throw Error('must not execute delivery retry');});
    await svc.flush();
    assert.equal(executions,0);assert.equal(second.requests.length,1);
    const before=firstDelivery[0].request,after=second.requests[0].request;
    assert.equal(before.data.uuid,pending.id);assert.deepEqual(after,before);
    assert.equal(after.path.message_id,'om_request');assert.equal(after.data.reply_in_thread,true);
    assert.equal(after.data.msg_type,'interactive');assert.equal(panels(after).length,2);
    assert.ok(panels(after).every(p=>p.expanded===false));
    const delivered=store.one('SELECT * FROM outbox WHERE id=?',pending.id);
    assert.equal(delivered.state,'sent');assert.equal(delivered.remote,'om_delivery_1');
    assert.equal(delivered.presentation,pending.presentation);
  }finally{if(svc&&store)await stop(svc,store);else store?.close();rmSync(dir,{recursive:true,force:true});}
});

test('group and private result presentations stay in their own routes and do not enter model input',async()=>{
  const scopes=[base,{...base,chatId:'oc_private',chatType:'p2p'}],fixtures=[];
  try{
    for(const [index,c] of scopes.entries()){
      const store=new Store(':memory:'),wire=transport(c),marker={...presentation,usage:{...presentation.usage,inputTokens:120+index,totalTokens:132+index}};
      const prompts=[];
      const svc=new Service(store,wire,c,async(task,kind,prompt)=>{
        prompts.push(prompt);return {session:'session-'+index,text:JSON.stringify({reply:'result-'+index,next:null}),presentation:marker};
      });
      fixtures.push({store,svc,wire,marker,prompts});
      svc.receive(event(c,'om_scope_'+index));await svc.tick();
    }
    for(const [index,f] of fixtures.entries()){
      const rows=f.store.all('SELECT * FROM outbox WHERE presentation IS NOT NULL');assert.equal(rows.length,1);
      assert.equal(rows[0].chat,scopes[index].chatId);assert.deepEqual(JSON.parse(rows[0].presentation),f.marker);
      const delivery=f.wire.requests.find(x=>x.request.data.uuid===rows[0].id);
      assert.equal(delivery.request.data.reply_in_thread,index===0);
      assert.equal(delivery.request.path.message_id,'om_scope_'+index);
      assert.ok(f.prompts.every(p=>!p.includes('cachedInputTokens')&&!p.includes('gpt-test-telemetry')));
      assert.equal(f.store.all('SELECT id FROM tasks').length,1);
    }
  }finally{for(const f of fixtures)await stop(f.svc,f.store);}
});

test('a failed runner delivers only its own partial execution metadata in the original topic',async()=>{
  const store=new Store(':memory:'),wire=transport(base);
  const failed={...presentation,status:'failed',usageIncomplete:true,steps:[{label:'执行命令',status:'failed',exitCode:2}]};
  const svc=new Service(store,wire,base,async()=>{throw Object.assign(Error('isolated runner failure'),{presentation:failed});});
  try{
    const task=svc.receive(event(base,'om_failed'));await svc.tick();
    const out=store.one('SELECT * FROM outbox WHERE presentation IS NOT NULL');
    assert.equal(out.root,'om_failed');assert.equal(out.chat,base.chatId);assert.deepEqual(JSON.parse(out.presentation),failed);
    assert.equal(store.task(task.task).state,'failed');assert.equal(out.state,'sent');
    const delivery=wire.requests.filter(x=>x.request.data.uuid===out.id);assert.equal(delivery.length,1);
    assert.equal(panels(delivery[0].request).length,2);
  }finally{await stop(svc,store);}
});

test('protocol and native-mention delivery remain text even if presentation metadata exists',async()=>{
  const wire=transport(base),envelope={kind:'request',exchange:'e',message:'m',to:'ou_peer',expectsReply:true,turn:1,deadline:Date.now()+60000};
  const bodies=['question\n[agent-collab:v1]'+JSON.stringify(envelope),'<at user_id="ou_owner">Leon</at> pending'];
  for(const [index,body] of bodies.entries())await wire.send({id:'stable-'+index,chat:base.chatId,root:'om_root',body,presentation:JSON.stringify(presentation)});
  for(const [index,sent] of wire.requests.entries()){
    assert.equal(sent.request.data.msg_type,'text');assert.equal(sent.request.data.uuid,'stable-'+index);
    assert.equal(JSON.parse(sent.request.data.content).text,bodies[index]);
  }
  assert.deepEqual(decode(JSON.parse(wire.requests[0].request.data.content).text).envelope,envelope);
});

test('old pending outbox rows migrate without losing their body, identity or delivery state',()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-presentation-migrate-')),path=join(dir,'state.sqlite');
  let db=new DatabaseSync(path),store;
  try{
    db.exec("CREATE TABLE outbox(id TEXT PRIMARY KEY,chat TEXT NOT NULL,root TEXT,consult TEXT,body TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',remote TEXT,error TEXT,attempts INTEGER NOT NULL DEFAULT 0)");
    db.prepare('INSERT INTO outbox(id,chat,root,body) VALUES(?,?,?,?)').run('old-id','oc_group','om_old','old pending reply');
    db.close();db=null;store=new Store(path);
    const out=store.one('SELECT * FROM outbox WHERE id=?','old-id');
    assert.equal(out.body,'old pending reply');assert.equal(out.root,'om_old');assert.equal(out.state,'pending');assert.equal(out.presentation,null);
  }finally{db?.close();store?.close();rmSync(dir,{recursive:true,force:true});}
});
