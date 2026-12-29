import test from 'node:test';
import assert from 'node:assert/strict';
import {projectVisibleMessage,buildAwarenessInput,buildPublicAnswerInput} from '../lib/awareness-input.mjs';

const now=2_000_000,app='cli_app',chat='oc_a',botId='ou_bot';
function raw(id,fields={}){
  return {message_id:id,chat_id:chat,create_time:String(now-1000),msg_type:'text',sender:{sender_type:'user',id:'ou_alice'},
    body:{content:JSON.stringify({text:'你好'})},...fields};
}
const config={app,chat,botId};
const project=(value,event)=>projectVisibleMessage(value,{...config,event});
const make=(id,extra={})=>project(raw(id,extra));

test('a rootless bot message is a public candidate even when no task was registered',()=>{
  const request=make('om_request',{sender:{sender_type:'app',id:'cli_bot',open_bot_id:botId},
    body:{content:JSON.stringify({text:'请告诉我结果'})}});
  const event=make('om_event',{create_time:String(now),body:{content:JSON.stringify({text:'结果已经出来了'})}});
  const result=buildAwarenessInput({...config,event,recent:[request],now});
  assert.deepEqual(result.input.candidates,[{key:'C1',kind:'public',sourceMessages:['om_request'],subject:null}]);
  assert.equal(result.input.recent[0].sender,'Baymax');
  assert.equal(result.candidatesByKey.get('C1').task,null);
  assert.ok(!JSON.stringify(result.input).includes('ou_bot'));
});

test('only a verified exact same-group root promotes a public candidate to a task',()=>{
  const first=make('om_question',{root_id:'om_root',sender:{sender_type:'app',id:'cli_bot',open_bot_id:botId}});
  const current=make('om_new',{create_time:String(now)});
  const makeInput=roots=>buildAwarenessInput({...config,event:current,recent:[first],taskRoots:roots,now});
  assert.equal(makeInput([{app,chat:'oc_other',root:'om_root',task:'T-abc'}]).input.candidates[0].kind,'public');
  const trusted=makeInput([{app,chat,root:'om_root',task:'T-abc'}]);
  assert.equal(trusted.input.candidates[0].kind,'task');
  assert.equal(trusted.candidatesByKey.get('C1').task,'T-abc');
  assert.ok(!JSON.stringify(trusted.input).includes('T-abc'));
  assert.equal(makeInput([{app,chat,root:'om_root',task:'T-abc'}, {app,chat,root:'om_root',task:'T-def'}]).input.candidates[0].kind,'public');
});

test('public projection verifies actual platform source, sender, group and deletion',()=>{
  for(const item of [raw('om_1',{chat_id:'oc_other'}),raw('bad'),raw('om_1',{deleted:true}),
    raw('om_1',{sender:{sender_type:'app',id:'cli_no_bot'}}),raw('om_1',{create_time:'0'}),
    raw('om_1',{root_id:'bad'}),raw('om_1',{msg_type:'file'})])assert.throws(()=>project(item));
  const event={app,chat,id:'om_1',chatType:'group',sender:'ou_alice',senderType:'user',mentions:[],mentioned:false};
  assert.equal(project(raw('om_1'),event).sender,'ou_alice');
  for(const change of [{chat:'oc_other'},{sender:'ou_unknown'},{senderType:'app'},{sourceChat:'oc_other'},{privateReply:true},{chatType:'p2p'}])
    assert.throws(()=>project(raw('om_1'),{...event,...change}));
});

test('folded cards, protocols, attachment resource keys and obvious credentials do not enter the input',()=>{
  const card={body:{elements:[{tag:'markdown',content:'公开信息 token=shh\n[图片：img_private]'},
    {tag:'collapsible_panel',elements:[{tag:'markdown',content:'PRIVATE_HIDDEN'}]},
    {tag:'markdown',content:'\n[agent-collab:v1]{"private":"secret"}'}]}};
  const p=project(raw('om_1',{msg_type:'interactive',body:{content:JSON.stringify(card)}}));
  assert.ok(p.text.includes('公开信息'));assert.ok(p.text.includes('[已省略]'));assert.ok(p.partial);
  for(const secret of ['PRIVATE_HIDDEN','img_private','shh','agent-collab:v1'])assert.ok(!p.text.includes(secret),secret);
});

test('real event mentions win over history; sender and mentions use stable local aliases',()=>{
  const mentions=[{id:'ou_alice',key:'@_user_1'},{id:botId,key:'@_user_2'}];
  const e={app,chat,id:'om_event',chatType:'group',sender:'ou_alice',senderType:'user',
    mentions:[{id:botId},{id:'ou_alice'}],mentioned:true};
  const item=project(raw('om_event',{mentions,body:{content:JSON.stringify({text:'@_user_2 看看'})}}),e);
  const prior=make('om_prior',{sender:{sender_type:'user',id:'ou_alice'}});
  const input=buildAwarenessInput({...config,event:item,recent:[prior],now}).input;
  assert.equal(input.event.sender,input.recent[0].sender);
  assert.deepEqual(input.event.mentions,['Baymax',input.event.sender]);
  assert.ok(input.event.text.includes('@Baymax'));
  assert.ok(!JSON.stringify(input).includes('ou_alice'));
});

test('large and repeated mention lists are bounded, deduplicated, and retain Baymax identity',()=>{
  const ids=Array.from({length:20},(_,i)=>({id:'ou_user_'+i}));
  const event={...make('om_event',{create_time:String(now)}),mentions:[...ids,ids[0],{id:botId}],mentioned:true};
  const input=buildAwarenessInput({...config,event,now}).input;
  assert.equal(input.event.mentions.length,16);
  assert.equal(new Set(input.event.mentions).size,16);
  assert.ok(input.event.mentions.includes('Baymax'));
  assert.equal(input.event.partial,true);assert.equal(input.complete,false);
});

test('other groups, private synthetic messages, duplicates and overlong context cannot leak',()=>{
  const e=make('om_event',{create_time:String(now)}),good=make('om_good');
  const wrong={...good,chat:'oc_other',id:'om_other',text:'OTHER_GROUP_SECRET'};
  const privateRow={...good,id:'om_private',privateReply:true,text:'PRIVATE_SECRET'};
  const rows=[wrong,privateRow,good,good,...Array.from({length:24},(_,i)=>({...good,id:'om_'+i,created:now-1000+i,text:'x'.repeat(4000)}))];
  const {input}=buildAwarenessInput({...config,event:e,recent:rows,now});
  assert.equal(input.complete,false);
  assert.ok(!JSON.stringify(input).includes('OTHER_GROUP_SECRET'));assert.ok(!JSON.stringify(input).includes('PRIVATE_SECRET'));
  assert.ok(input.recent.reduce((n,x)=>n+x.text.length, input.event.text.length)<=16000);
  assert.equal(new Set(input.recent.map(x=>x.message)).size,input.recent.length);
  const ids=new Set(input.recent.map(x=>x.message));
  assert.ok(input.candidates.every(x=>x.sourceMessages.every(id=>ids.has(id))));
});

test('public answer builder accepts only same-group bounded evidence and no task history',()=>{
  const e=make('om_event',{create_time:String(now)}),evidence=make('om_evidence');
  const input=buildPublicAnswerInput({...config,event:e,evidence:[evidence],now});
  assert.deepEqual(Object.keys(input).sort(),['complete','event','evidence']);
  assert.equal(input.evidence[0].message,'om_evidence');
  assert.throws(()=>buildPublicAnswerInput({...config,event:e,evidence:[{...evidence,chat:'oc_other'}],now}));
  assert.throws(()=>buildPublicAnswerInput({...config,event:e,evidence:[evidence,evidence],now}));
  assert.throws(()=>buildPublicAnswerInput({...config,event:e,evidence:[{...evidence,sourceChat:'oc_other'}],now}));
});

test('a multi-turn bot follow-up retains Baymax’s native mention anchor within candidate limits',()=>{
  const question=make('om_question',{create_time:String(now-5000),sender:{sender_type:'app',id:'cli_bot',open_bot_id:botId},
    mentions:[{id:'ou_peer',key:'@_user_1'}],body:{content:JSON.stringify({text:'@_user_1 请核对'})}});
  const replies=Array.from({length:26},(_,i)=>make('om_follow_'+i,{root_id:'om_question',create_time:String(now-1000+i)}));
  const event=make('om_event',{create_time:String(now),sender:{sender_type:'app',id:'cli_peer',open_bot_id:'ou_peer'}});
  const built=buildAwarenessInput({...config,event,recent:[question,...replies],now});
  assert.ok(built.input.candidates[0].sourceMessages.includes('om_question'));
  assert.ok(built.input.recent.some(row=>row.message==='om_question'));
  assert.ok(built.input.candidates[0].sourceMessages.length<=4);
});

test('many native mentions are deduplicated and bounded with incomplete flag',()=>{
  const e=make('om_event',{create_time:String(now),mentions:[...Array.from({length:19},(_,i)=>({id:'ou_member_'+i,key:'@_user_'+i})),
    {id:botId,key:'@_user_20'},{id:botId,key:'@_user_20'}]});
  const input=buildAwarenessInput({...config,event:e,recent:[],now}).input;
  assert.equal(input.event.mentions.length,16);assert.equal(new Set(input.event.mentions).size,16);
  assert.equal(input.event.mentions[0],'Baymax');assert.equal(input.event.partial,true);assert.equal(input.complete,false);
});

test('edited messages do not reuse the prior live mention list as current evidence',()=>{
  const event={app,chat,id:'om_event',chatType:'group',sender:'ou_alice',senderType:'user',
    mentions:[{id:botId}],mentioned:true};
  const item=project(raw('om_event',{updated:true,mentions:[],body:{content:JSON.stringify({text:'内容已修改'})}}),event);
  assert.equal(item.mentioned,false);assert.deepEqual(item.mentions,[]);assert.equal(item.partial,true);
});
