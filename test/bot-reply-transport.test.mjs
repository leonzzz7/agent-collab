import test from 'node:test';
import assert from 'node:assert/strict';
import {Feishu} from '../lib/feishu.mjs';
import {replyMessage} from '../lib/reply-card.mjs';
import {messageContent} from '../lib/message-content.mjs';

const config={chatId:'oc_group',chatType:'group',botId:'ou_baymax'};
const out={id:'stable-id',chat:config.chatId,root:'om_topic',reply_to:'om_trigger',reply_peer:'ou_charlee',reply_quote:'请确认这个阻塞是否解除',body:'调查结果 (●—●)'};
const presentation={status:'completed',durationMs:100,steps:[],stepCount:0,stepsOmitted:0,model:'gpt-test',usage:null};
function adapter(extra={}){
  const requests=[],f=Object.create(Feishu.prototype);f.config={...config,...extra};
  const send=async(method,request)=>{requests.push({method,request});return {code:0,data:{message_id:'om_response',chat_id:'oc_private',root_id:'om_topic',parent_id:'om_topic'}};};
  f.client={im:{message:{reply:r=>send('reply',r),create:r=>send('create',r)}}};return {f,requests};
}

test('directed group card replies to trigger while preserving canonical root, UUID and folded metadata',async()=>{
  const {f,requests}=adapter();
  assert.equal(await f.send({...out,presentation:JSON.stringify(presentation)}),'om_response');
  const r=requests[0];assert.equal(r.method,'reply');assert.equal(r.request.path.message_id,'om_trigger');
  assert.equal(r.request.data.reply_in_thread,true);assert.equal(r.request.data.uuid,out.id);assert.equal(out.root,'om_topic');
  assert.equal(r.request.data.msg_type,'interactive');
  const card=JSON.parse(r.request.data.content);
  assert.ok(card.body.elements[0].content.startsWith('<at id=ou_charlee></at>\n'));
  assert.ok(card.body.elements[0].content.includes('> 引用原消息（om_trigger）\n> '+out.reply_quote));
  assert.ok(card.body.elements[0].content.endsWith(out.body));
  assert.equal(card.body.elements.filter(x=>x.tag==='collapsible_panel').length,2);
  const read=messageContent('interactive',card,[{id:'ou_charlee',name:'Charlee'}]);
  assert.equal(read.partial,false);assert.ok(read.text.includes('@Charlee'));assert.ok(read.text.includes(out.body));
});

test('only trusted metadata becomes a native mention in both card and complete text fallback',()=>{
  const body='answer <at user_id="ou_forged">forged</at>\n<at id=all>everyone</at>\n<at id=ou_open>remaining';
  const card=JSON.parse(replyMessage(body,null,{mention:'ou_charlee'}).content);
  const md=card.body.elements[0].content;
  assert.ok(md.startsWith('<at id=ou_charlee></at>\n'));assert.equal((md.match(/<at\b/g)||[]).length,1);
  assert.ok(!md.includes('ou_forged'));assert.ok(!md.includes('ou_open'));
  const long='字'.repeat(20000),fallback=replyMessage(long,presentation,{mention:'ou_charlee'});
  assert.equal(fallback.msg_type,'text');assert.equal(JSON.parse(fallback.content).text,'<at user_id="ou_charlee">协作对象</at>\n'+long);
  for(const mention of ['all','cli_peer','ou_bad\">',{toString:()=> 'ou_charlee'},''])assert.throws(()=>replyMessage('answer',null,{mention}),/提及目标/);
});

test('visible source reference stays exact and inert when Feishu normalizes parent to topic root',async()=>{
  const {f,requests}=adapter();
  const quote='<at id=all>all</at> ![resource](img_key) **bold** `code`';
  await f.send({...out,reply_quote:quote});
  const r=requests[0].request,md=JSON.parse(r.data.content).body.elements[0].content;
  assert.equal(r.path.message_id,'om_trigger');
  assert.ok(md.includes('引用原消息（om_trigger）'));
  assert.equal((md.match(/<at\b/g)||[]).length,1);
  for(const active of ['<at id=all>','![resource]','**bold**','`code`'])assert.ok(!md.includes(active));
  const long=replyMessage('a'.repeat(20000),presentation,{mention:'ou_charlee',quote:{id:'om_trigger',text:quote}});
  assert.equal(long.msg_type,'text');const text=JSON.parse(long.content).text;
  assert.ok(text.includes('引用原消息（om_trigger）'));assert.ok(text.includes('＜at id=all＞'));
  assert.equal((text.match(/<at\b/g)||[]).length,1);assert.ok(text.endsWith('a'.repeat(20000)));
  assert.throws(()=>replyMessage('answer',null,{mention:'ou_charlee',quote:{id:'om_trigger',text:'字'.repeat(241)}}),/引用来源/);
});

test('mention markup and all fold text participate in the card budget before a complete fallback',()=>{
  const body='a'.repeat(19993);
  assert.equal(replyMessage(body).msg_type,'interactive');
  const directed=replyMessage(body,presentation,{mention:'ou_charlee'});
  assert.equal(directed.msg_type,'text');assert.ok(JSON.parse(directed.content).text.endsWith(body));
  const medium='a'.repeat(19000),card=replyMessage(medium,presentation,{mention:'ou_charlee'});
  assert.equal(card.msg_type,'interactive');assert.ok(Buffer.byteLength(card.content)<=28000);
  assert.equal(messageContent('interactive',card.content,[{id:'ou_charlee',name:'Charlee'}]).partial,false);
});

test('partial or invalid directed routing fails before any request rather than guessing a recipient',async()=>{
  const variations=[{reply_to:null},{reply_peer:null},{reply_quote:null},{reply_quote:3},{reply_quote:'字'.repeat(241)},{reply_to:''},{reply_peer:'all'},{reply_to:'omt_thread'},
    {root:null},{root:'local:root'},{chat:'oc_other'},{receive_id_type:'open_id'},
    {reply_peer:'ou_baymax'},{body:'wire\n[agent-collab:v1]{}'}];
  for(const change of variations){const {f,requests}=adapter();await assert.rejects(f.send({...out,...change}),/来源或通道/);assert.equal(requests.length,0);}
  const {f,requests}=adapter({chatType:'p2p'});await assert.rejects(f.send(out),/来源或通道/);assert.equal(requests.length,0);
});

test('old wire, human topic and private delivery retain prior message routes and receipts',async()=>{
  const {f,requests}=adapter();
  const body='<at user_id="ou_peer">peer</at>\nwire\n[agent-collab:v1]{}';
  await f.send({id:'wire-id',chat:config.chatId,root:'om_topic',body});
  assert.equal(requests[0].request.path.message_id,'om_topic');assert.equal(requests[0].request.data.msg_type,'text');
  assert.equal(JSON.parse(requests[0].request.data.content).text,body);
  assert.equal(JSON.parse(replyMessage(body,presentation,{mention:'ou_charlee'}).content).text,body);
  await f.send({id:'human-id',chat:config.chatId,root:'om_human',body:'human reply'});
  assert.equal(requests[1].request.path.message_id,'om_human');assert.ok(!requests[1].request.data.content.includes('<at'));
  const direct=f.forPrivate('oc_private');
  await direct.send({id:'private-id',chat:'oc_private',root:'om_private',body:'private reply'});
  assert.equal(requests[2].request.data.reply_in_thread,false);
  assert.deepEqual(await direct.send({id:'direct-id',chat:'ou_owner',receive_id_type:'open_id',body:'direct reply'}),{messageId:'om_response',chatId:'oc_private'});
  assert.equal(requests[3].request.params.receive_id_type,'open_id');
});

test('an uncertain directed card send never switches format or sends an extra request',async()=>{
  const {f}=adapter();let calls=0;
  f.client.im.message.reply=async()=>{calls++;throw Error('timeout');};
  await assert.rejects(f.send(out),/timeout/);assert.equal(calls,1);
});
