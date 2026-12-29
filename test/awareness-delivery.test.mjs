import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {AwarenessQueue} from '../lib/awareness-queue.mjs';
import {projectVisibleMessage} from '../lib/awareness-input.mjs';
import {awarenessFingerprint} from '../lib/awareness-service.mjs';

function fixture(t){
  const c={appId:'cli_a',chatId:'oc_a',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
  const store=new Store(':memory:'),raw=new Map(),sent=[];
  const transport={getMessage:async id=>{const row=raw.get(id);if(row instanceof Error)throw row;return row;},send:async out=>{sent.push(out);return 'om_sent';}};
  const service=new Service(store,transport,c,async()=>{throw Error('model must not run');});
  const queue=new AwarenessQueue(store,c);service.awareness={queue,stop(){}};
  t.after(async()=>{service.disable();await service.reactions.stop();store.close();});
  const created=Date.now()+1,event={app:c.appId,chat:c.chatId,chatType:'group',id:'om_event',sender:'ou_user',
    senderType:'user',created,source:'platform-event',mentions:[],mentioned:false};
  const make=(id,text,sender='ou_user')=>({message_id:id,chat_id:c.chatId,create_time:String(created),msg_type:'text',
    sender:{sender_type:'user',id:sender},body:{content:JSON.stringify({text})}});
  raw.set('om_event',make('om_event','当前问题'));raw.set('om_source',make('om_source','公开依据','ou_other'));
  const project=(id,e)=>{const r=raw.get(id),p=projectVisibleMessage(r,{app:c.appId,chat:c.chatId,botId:c.botId,event:e});return awarenessFingerprint(r,p);};
  assert.ok(queue.enqueue(event,'platform-event').accepted);const claim=queue.claim();assert.ok(claim);
  const decision={kind:'followup',replyNeeded:true,eventHash:project('om_event',event),
    evidence:[{id:'om_source',hash:project('om_source')}],complete:true,target:{kind:'public',root:'om_source',task:null}};
  assert.ok(queue.remember(event.id,claim.claim_token,decision));
  const result=queue.finish(event.id,{token:claim.claim_token,reply:'公开回答'});assert.ok(result.outbox);
  return {store,service,queue,raw,sent,out:result.outbox};
}

test('a group-awareness reply rechecks the source and sends its existing outbox once',async t=>{
  const f=fixture(t);await f.service.flush();await f.service.flush();
  assert.equal(f.sent.length,1);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'sent');
});

test('edited evidence cancels the unsent response and reclassifies without sending',async t=>{
  const f=fixture(t);f.raw.get('om_source').body.content=JSON.stringify({text:'内容已编辑'});
  await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'cancelled');
  assert.equal(f.store.one('SELECT state FROM awareness_intake WHERE message=?','om_event').state,'pending');
});

test('temporary source read failure retains the original unsent outbox',async t=>{
  const f=fixture(t);f.raw.set('om_source',Error('network unavailable'));await f.service.flush();
  assert.equal(f.sent.length,0);const row=f.store.one('SELECT state,attempts FROM outbox WHERE id=?',f.out);
  assert.equal(row.state,'pending');assert.equal(row.attempts,0);
});

test('a send with uncertain receipt is not automatically repeated',async t=>{
  const f=fixture(t);f.store.run('UPDATE outbox SET attempts=1 WHERE id=?',f.out);await f.service.flush();
  assert.equal(f.sent.length,0);assert.equal(f.store.one('SELECT state FROM outbox WHERE id=?',f.out).state,'uncertain');
});
