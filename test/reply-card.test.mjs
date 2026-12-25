import test from 'node:test';
import assert from 'node:assert/strict';
import {replyMessage} from '../lib/reply-card.mjs';
import {Feishu} from '../lib/feishu.mjs';
import {decode} from '../lib/conversations.mjs';
import {messageContent} from '../lib/message-content.mjs';
import {subjectOf} from '../lib/task-subject.mjs';

test('ordinary reply uses a readable card with Markdown, code, links and Baymax face',()=>{
  const body='已完成。 (●—●)\n\n- 第一项\n- [结果](https://example.com/result?a=1&b=2)\n\n```go\nif a < b { fmt.Println("ok") }\n```';
  const data=replyMessage(body),card=JSON.parse(data.content);
  assert.equal(data.msg_type,'interactive');assert.equal(card.schema,'2.0');
  assert.equal(card.body.elements[0].content,body);
  const projected=messageContent('interactive',data.content);
  assert.equal(projected.partial,false);assert.ok(projected.text.endsWith(body));
});

test('valid and malformed collaboration tails and native mentions stay byte-identical text',()=>{
  const wire={kind:'request',exchange:'e',message:'m',to:'ou_peer',expectsReply:true,turn:1,deadline:Date.now()+60000};
  for(const body of ['question\n[agent-collab:v1]'+JSON.stringify(wire),'question\n[agent-collab:v1]{broken','<at user_id="ou_owner">Leon</at> 任务受阻','   ']){
    const data=replyMessage(body);assert.equal(data.msg_type,'text');assert.equal(JSON.parse(data.content).text,body);
  }
  assert.deepEqual(decode(JSON.parse(replyMessage('question\n[agent-collab:v1]'+JSON.stringify(wire)).content).text).envelope,wire);
});

test('registered mentions use only the recorded exact prefix, with task identity before mentions',()=>{
  const peers=['ou_a','ou_b'],prefix=peers.map(x=>`<at user_id="${x}">协作参与者</at>`).join(' ')+'\n';
  const url='https://github.com/example/project/pull/78',body=prefix+`请评审 [PR #78](${url})。`;
  const sent=replyMessage(body,null,{recipients:peers});assert.equal(sent.msg_type,'interactive');
  assert.equal(subjectOf(messageContent('interactive',sent.content).text).subject,url);
  assert.throws(()=>replyMessage(body,null,{recipients:['ou_a','ou_forged']}),/不一致/);
  assert.throws(()=>replyMessage(body+'<at id=all></at>',null,{recipients:peers}),/未经核验/);
  assert.throws(()=>replyMessage(body,null,{recipients:['ou_a','ou_a']}),/无效/);
  const long=prefix+'**结论** '+('字'.repeat(15000))+' [详情](https://example.com)';
  const fallback=replyMessage(long,null,{recipients:peers});assert.equal(fallback.msg_type,'text');
  assert.match(JSON.parse(fallback.content).text,/结论/);assert.match(JSON.parse(fallback.content).text,/详情（https:\/\/example.com）/);
  assert.ok(!JSON.parse(fallback.content).text.includes('**'));
  const doc='https://example.feishu.cn/docx/abcdef';
  const mixed=replyMessage(prefix+`请审阅文档 ${doc}\nPR #78: ${url} 是参考资料`,null,{recipients:peers});
  assert.equal(subjectOf(messageContent('interactive',mixed.content).text).subject,doc);
  assert.ok(!JSON.parse(mixed.content).body.elements[0].content.includes('PR #78 · '+doc));
});

test('presentation cannot activate raw card HTML or image resources; code stays literal',()=>{
  const body='<person id="ou_person"></person> &lt;img src=x&gt;\n![image](img_resource)\n`<img src=x>`\n``<tag>``\n> 引用\n```xml\n<img src=x>\n```';
  const md=JSON.parse(replyMessage(body).content).body.elements[0].content;
  assert.ok(md.includes('&lt;person'));assert.ok(md.includes('&amp;lt;img'));
  assert.ok(md.includes('&#33;[image]'));assert.ok(md.includes('`<img src=x>`'));
  assert.ok(md.includes('```xml\n<img src=x>\n```'));
  assert.ok(md.includes('``<tag>``'));assert.ok(md.includes('> 引用'));
});

test('card byte budget counts UTF-8 and serialized escapes without dropping long results',()=>{
  for(const body of ['字'.repeat(20000),'😀'.repeat(10000),'"\\\n'.repeat(8000),'a'.repeat(20000)]){
    const data=replyMessage(body);assert.equal(data.msg_type,'text');assert.equal(JSON.parse(data.content).text,body);
  }
  const body='字'.repeat(8000);assert.equal(replyMessage(body).msg_type,'interactive');
  assert.ok(Buffer.byteLength(replyMessage(body).content)<=28000);
  assert.equal(messageContent('interactive',replyMessage('a'.repeat(19993)).content).partial,false);
});

function adapter(chatType='group'){
  const calls=[],f=Object.create(Feishu.prototype);f.config={chatId:'oc_chat',chatType};
  const send=async(method,request)=>{calls.push({method,request});return {code:0,data:{message_id:'om_sent',chat_id:'oc_dm'}};};
  f.client={im:{message:{reply:r=>send('reply',r),create:r=>send('create',r)}}};return {f,calls};
}

test('card delivery preserves group thread, private reply, direct recipient, UUID and receipt',async()=>{
  const {f,calls}=adapter();
  assert.equal(await f.send({id:'same-id',chat:'oc_chat',root:'om_root',body:'结果'}),'om_sent');
  assert.equal(calls[0].request.data.msg_type,'interactive');assert.equal(calls[0].request.data.uuid,'same-id');
  assert.equal(calls[0].request.path.message_id,'om_root');assert.equal(calls[0].request.data.reply_in_thread,true);
  const direct=f.forPrivate('oc_chat');await direct.send({id:'private-id',chat:'oc_chat',root:'om_dm',body:'私聊'});
  assert.equal(calls[1].request.data.reply_in_thread,false);
  assert.deepEqual(await direct.send({id:'direct-id',chat:'ou_owner',receive_id_type:'open_id',body:'结果'}),{messageId:'om_sent',chatId:'oc_dm'});
  assert.equal(calls[2].request.params.receive_id_type,'open_id');assert.equal(calls[2].request.data.receive_id,'ou_owner');
});

test('uncertain card delivery does not fall back to a duplicate text send',async()=>{
  const {f}=adapter();let calls=0;
  f.client.im.message.reply=async()=>{calls++;throw Error('network timeout');};
  await assert.rejects(f.send({id:'stable',chat:'oc_chat',root:'om_root',body:'answer'}),/network timeout/);
  assert.equal(calls,1);
});

const presentation={status:'completed',durationMs:1250,steps:[
  {label:'执行命令',status:'completed',durationMs:900,exitCode:0},
  {label:'修改文件',status:'failed',durationMs:100}
],stepCount:2,stepsOmitted:0,model:'gpt-6.1-sol',usageScope:'thread',
usage:{inputTokens:1234,cachedInputTokens:1000,outputTokens:120,totalTokens:1354,reasoningOutputTokens:20}};

test('completed result adds two collapsed panels with observed steps and cumulative model usage',()=>{
  const data=replyMessage('正文与颜文字 (●—●)',presentation),card=JSON.parse(data.content);
  assert.equal(data.msg_type,'interactive');assert.equal(card.body.elements.length,3);
  const [body,process,usage]=card.body.elements;
  assert.equal(body.content,'正文与颜文字 (●—●)');
  for(const p of [process,usage]){assert.equal(p.tag,'collapsible_panel');assert.equal(p.expanded,false);}
  const processText=process.elements[0].text.content,usageText=usage.elements[0].text.content;
  assert.match(process.header.title.content,/本轮结束/);
  assert.match(processText,/执行命令.*退出码 0/);assert.match(processText,/修改文件.*失败/);
  assert.match(usage.header.title.content,/输入 1,234.*输出 120.*会话累计/);
  assert.match(usageText,/本会话累计（执行器上报）/);
  assert.match(usageText,/缓存读取：1,000（已包含在输入中）/);
  assert.match(usageText,/总计：1,354/);assert.match(usageText,/推理输出：20（已包含在输出中）/);
  assert.match(usageText,/不等同于本轮用量、上下文占用或订阅额度/);
  const projected=messageContent('interactive',data.content);
  assert.equal(projected.partial,false);assert.match(projected.text,/正文与颜文字/);assert.match(projected.text,/执行命令/);
});

test('missing usage stays explicit while genuine zeros are displayed and incomplete totals are labelled',()=>{
  const unknown=JSON.parse(replyMessage('answer',{status:'timeout',durationMs:0,steps:[],stepCount:0,model:null,usage:null}).content);
  assert.match(unknown.body.elements[1].header.title.content,/本轮超时.*0 步.*0 秒/);
  assert.match(unknown.body.elements[2].header.title.content,/模型未上报.*用量未上报/);
  const zeros={...presentation,usageIncomplete:true,usage:{inputTokens:0,cachedInputTokens:0,outputTokens:0,totalTokens:0}};
  const panel=JSON.parse(replyMessage('answer',zeros).content).body.elements[2];
  assert.match(panel.header.title.content,/输入 0.*输出 0/);
  assert.match(panel.elements[0].text.content,/总计：0/);assert.match(panel.elements[0].text.content,/上报不完整/);
  const wrongScope=JSON.parse(replyMessage('answer',{...presentation,usageScope:'turn'}).content).body.elements[2];
  assert.match(wrongScope.header.title.content,/用量未上报/);
});

test('diagnostics never expose arbitrary labels, model HTML or native command payloads',()=>{
  const p={...presentation,status:'constructor',model:'<at id=all></at>',steps:[
    {label:'secret-command --key=HIDDEN',command:'MUST_NOT_LEAK',output:'PRIVATE_LOG',status:'__proto__',durationMs:-3}
  ],stepCount:1};
  const card=JSON.parse(replyMessage('safe',p).content),json=JSON.stringify(card);
  for(const hidden of ['secret-command','HIDDEN','MUST_NOT_LEAK','PRIVATE_LOG','<at','[object Object]'])assert.ok(!json.includes(hidden));
  assert.match(json,/工具调用/);assert.match(json,/结果未上报/);assert.match(json,/模型未上报/);
});

test('optional panels yield to complete body when the combined read or byte budget is exceeded',()=>{
  const body='a'.repeat(19993),card=JSON.parse(replyMessage(body,presentation).content);
  assert.equal(card.body.elements.length,1);assert.equal(card.body.elements[0].content,body);
  assert.equal(messageContent('interactive',card).partial,false);
  const excessive={...presentation,steps:Array.from({length:1000},()=>({label:'执行命令',status:'completed',durationMs:1,exitCode:0})),stepCount:1000};
  const bounded=JSON.parse(replyMessage('正文',excessive).content);
  assert.match(bounded.body.elements[1].elements[0].text.content,/另有 960 步未展示/);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded))<=28000);
  const incomplete=JSON.parse(replyMessage('正文',{...presentation,stepsIncomplete:true}).content);
  assert.match(incomplete.body.elements[1].header.title.content,/已记录 2 步/);
  assert.match(incomplete.body.elements[1].elements[0].text.content,/达到记录上限，可能还有未记录步骤/);
  for(const protocol of ['<at user_id="ou_owner">owner</at>','wire\n[agent-collab:v1]{}']){
    const data=replyMessage(protocol,presentation);assert.equal(data.msg_type,'text');assert.equal(JSON.parse(data.content).text,protocol);
  }
});
