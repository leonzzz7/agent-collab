import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Feishu} from '../lib/feishu.mjs';
import {Service} from '../lib/service.mjs';
import {Store} from '../lib/store.mjs';

const config={appId:'cli_test',appSecret:'fake-test-secret',botId:'ou_bot',owner:'ou_owner',chatId:'oc_group',runtime:'codex',project:'/tmp'};
const text=(id,time,extra={})=>({message_id:id,chat_id:config.chatId,create_time:String(time),msg_type:'text',
  sender:{id:'ou_peer',id_type:'open_id',sender_type:'user'},body:{content:JSON.stringify({text:id})},...extra});

test('topic context merges exact quoted roots from group and thread, excludes unrelated and deleted messages',async()=>{
  const f=new Feishu(config),root=text('om_root',1000,{thread_id:'omt_root'});
  f.client={im:{message:{get:async()=>({code:0,data:{items:[root]}}),list:async({params})=>({code:0,data:{has_more:false,items:
    params.container_id_type==='thread'?[text('om_thread',3000,{root_id:'om_root'})]:[
      text('om_quote',2000,{root_id:'om_root',parent_id:'om_root'}),
      text('om_thread',3000,{root_id:'om_root'}),text('om_deleted',4000,{root_id:'om_root',deleted:true}),
      text('om_other',5000,{root_id:'om_other'}),text('om_wrong_chat',6000,{root_id:'om_root',chat_id:'oc_elsewhere'}),
    ]}})}}};
  const value=await f.topicContext('om_root');
  assert.equal(value.available,true);assert.equal(value.partial,true);
  assert.deepEqual(value.items.map(item=>item.id),['om_root','om_quote','om_thread']);
});

test('topic context reports missing group history and bounded pagination as partial',async()=>{
  const f=new Feishu(config),root=text('om_root',1000,{thread_id:'omt_root'});
  f.client={im:{message:{get:async()=>({code:0,data:{items:[root]}}),list:async({params})=>{
    if(params.container_id_type==='thread')return {code:0,data:{items:[],has_more:false}};
    throw Error('history unavailable');
  }}}};
  assert.equal((await f.topicContext('om_root')).partial,true);
  f.client.im.message.list=async({params})=>params.container_id_type==='thread'
    ?{code:0,data:{items:[],has_more:false}}:{code:0,data:{items:[],has_more:true,page_token:params.page_token?'next-2':'next-1'}};
  assert.equal((await f.topicContext('om_root')).partial,true);
});

test('nested references include direct children only and hide private card panels',async()=>{
  const f=new Feishu(config),root=text('om_child',2000,{root_id:'om_top'});
  const card=text('om_reply',3000,{root_id:'om_top',parent_id:'om_child',msg_type:'interactive',body:{content:JSON.stringify({elements:[
    {tag:'markdown',content:'公开正文'},
    {tag:'collapsible_panel',elements:[{tag:'markdown',content:'PRIVATE_EXECUTION_AND_PROTOCOL'}]},
  ]})}});
  f.client={im:{message:{get:async()=>({code:0,data:{items:[root]}}),list:async()=>({code:0,data:{has_more:false,items:[card,
    text('om_sibling',3000,{root_id:'om_top',parent_id:'om_top'}),
    text('om_unknown_group',3000,{root_id:'om_top',parent_id:'om_child',chat_id:undefined})]}})}}};
  const result=await f.topicContext('om_child');
  assert.equal(result.partial,true);assert.deepEqual(result.items.map(x=>x.id),['om_child','om_reply']);
  assert.match(result.items[1].text,/公开正文/);assert.doesNotMatch(result.items[1].text,/PRIVATE_EXECUTION_AND_PROTOCOL/);
});

test('a child message without thread id discovers its verified topic root and sibling replies',async()=>{
  const f=new Feishu(config),child=text('om_child',2000,{root_id:'om_top'}),top=text('om_top',1000,{thread_id:'omt_top'});
  const sibling=text('om_sibling',3000,{root_id:'om_top',thread_id:'omt_top'});
  f.client={im:{message:{get:async({path})=>({code:0,data:{items:[path.message_id==='om_top'?top:child]}}),
    list:async({params})=>({code:0,data:{has_more:false,items:params.container_id_type==='thread'?[sibling]:[]}})}}};
  const result=await f.topicContext('om_child');
  assert.equal(result.partial,false);assert.deepEqual(result.items.map(x=>x.id),['om_child','om_top','om_sibling']);
  f.config.since=1500;
  const bounded=await f.topicContext('om_child');assert.equal(bounded.partial,true);
  assert.deepEqual(bounded.items.map(x=>x.id),['om_child','om_sibling']);
  f.config.since=undefined;
  f.client.im.message.get=async({path})=>({code:0,data:{items:[path.message_id==='om_top'?{...top,chat_id:'oc_wrong'}:child]}});
  const rejected=await f.topicContext('om_child');assert.equal(rejected.partial,true);assert.ok(!rejected.items.some(x=>x.id==='om_sibling'));
});

test('child topic recovers older group-only sibling using verified original root and timestamp',async()=>{
  const f=new Feishu(config),child=text('om_child',5000,{root_id:'om_top'}),top=text('om_top',1000,{thread_id:'omt_top'});
  const sibling=text('om_older_sibling',2000,{root_id:'om_top',parent_id:'om_top'});
  let groupStart;
  f.client={im:{message:{get:async({path})=>({code:0,data:{items:[path.message_id==='om_top'?top:child]}}),
    list:async({params})=>{
      if(params.container_id_type==='thread')return {code:0,data:{has_more:false,items:[]}};
      groupStart=params.start_time;return {code:0,data:{has_more:false,items:[sibling]}};
    }}}};
  const value=await f.topicContext('om_child');
  assert.equal(groupStart,'0');assert.equal(value.partial,false);
  assert.deepEqual(value.items.map(item=>item.id),['om_child','om_top','om_older_sibling']);
  f.client.im.message.get=async({path})=>({code:0,data:{items:[path.message_id==='om_top'?{...top,chat_id:'oc_wrong'}:child]}});
  const unverified=await f.topicContext('om_child');
  assert.equal(unverified.partial,true);assert.deepEqual(unverified.items.map(item=>item.id),['om_child']);
});

test('unavailable or non-boolean pagination flags never prove replay completeness',async()=>{
  const f=new Feishu(config);
  for(const has_more of [undefined,null,'false',0]){
    f.client={im:{message:{list:async()=>({code:0,data:{items:[],has_more}})}}};
    await assert.rejects(f.replay('omt_topic','thread',1),/页面不完整/);
  }
});

test('chat replay rejects unknown message identity, timestamp and order',async()=>{
  const f=new Feishu(config);
  for(const items of [[text('om_no_time',1000,{create_time:undefined})],
    [text('om_first',2000),text('om_second',1000)],[text('',1000)]]){
    f.client={im:{message:{list:async()=>({code:0,data:{items,has_more:false}})}}};
    await assert.rejects(f.replay('oc_group','chat',1),error=>error.code==='REPLAY_PAGE_CHANGED');
  }
});

test('only a matching deleted platform message exposes the deleted error',async()=>{
  const f=new Feishu(config);
  f.client={im:{message:{get:async()=>({code:0,data:{items:[{message_id:'om_target',deleted:true}]}})}}};
  await assert.rejects(f.getMessage('om_target'),error=>error.code==='MESSAGE_DELETED');
  f.client.im.message.get=async()=>({code:0,data:{items:[{message_id:'om_other',deleted:true}]}});
  await assert.rejects(f.getMessage('om_target'),error=>error.code!=='MESSAGE_DELETED');
  f.client.im.message.get=async()=>({code:230027,data:{items:[{message_id:'om_target',deleted:true}]}});
  await assert.rejects(f.getMessage('om_target'),error=>error.code!=='MESSAGE_DELETED');
});

function pages(f,items){
  f.client={im:{message:{list:async({params})=>{
    if(params.container_id_type==='chat')return {code:0,data:{items:[],has_more:false}};
    assert.equal(params.sort_type,'ByCreateTimeAsc');
    assert.equal('start_time' in params,false);assert.equal('end_time' in params,false);
    const offset=Number(params.page_token||0),batch=items.slice(offset,offset+50);
    return {code:0,data:{items:batch,has_more:offset+50<items.length,page_token:String(offset+50)}};
  }}}};
}

test('thread replay overlaps its continuation and detects a changed or reordered page',async()=>{
  const f=new Feishu(config),items=Array.from({length:130},(_,i)=>text('om_'+i,(70+i)*1000));pages(f,items);
  const first=await f.replay('omt_root','thread',1,{maxPages:2,end:300});
  assert.equal(first.complete,false);assert.equal(first.items.length,100);assert.equal(first.nextPageToken,'50');
  const second=await f.replay('omt_root','thread',1,{maxPages:2,end:300,pageToken:first.nextPageToken,anchor:first.nextAnchor,anchorCount:first.nextAnchorCount});
  assert.equal(second.complete,true);assert.equal(second.items.length,80);
  items.splice(0,1);
  await assert.rejects(f.replay('omt_root','thread',1,{maxPages:2,end:300,pageToken:first.nextPageToken,anchor:first.nextAnchor,anchorCount:first.nextAnchorCount}),
    error=>error.code==='REPLAY_PAGE_CHANGED');
  const reordered=[text('om_first',2000),text('om_second',1000)];pages(f,reordered);
  await assert.rejects(f.replay('omt_root','thread',1),error=>error.code==='REPLAY_PAGE_CHANGED');
});

test('completed tail anchor accepts appended messages and avoids rescanning earlier pages',async()=>{
  const f=new Feishu(config),items=Array.from({length:130},(_,i)=>text('om_'+i,(70+i)*1000));pages(f,items);
  const first=await f.replay('omt_root','thread',1,{maxPages:5,end:300});
  assert.equal(first.complete,true);assert.equal(first.tailPageToken,'100');assert.equal(first.tailCount,30);
  items.push(text('om_new',200000));
  const next=await f.replay('omt_root','thread',190,{pageToken:first.tailPageToken,anchor:first.tailAnchor,anchorCount:first.tailCount,end:300});
  assert.equal(next.complete,true);assert.ok(next.items.some(item=>item.message_id==='om_new'));
  assert.ok(next.items.every(item=>Number(item.create_time)>=190000));
});

test('reconcile persists per-source continuation, deduplicates overlap and advances only after completion',async()=>{
  const f=new Feishu(config),now=Date.now(),items=Array.from({length:520},(_,i)=>text('om_'+i,now-(520-i)*1000,{root_id:'om_root'}));pages(f,items);
  const store=new Store(':memory:'),service=new Service(store,f,config);service.transport.thread=async()=>null;
  store.run('INSERT INTO sync_threads VALUES(?,?,?,?,?)',config.appId,config.chatId,'om_root','omt_root',now-600000);
  store.run('INSERT INTO meta VALUES(?,?)','sync:om_root',String(Math.floor((now-600000)/1000)));
  const old=store.one('SELECT value FROM meta WHERE key=?','sync:om_root').value,seen=[];
  service.receiveEvent=async event=>{
    seen.push(event.id);store.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',config.appId,event.id,config.chatId,null,event.sender,event.text,now);
    return {ignored:'test-intake'};
  };
  await service.reconcile();
  assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:om_root').value,old);
  assert.ok(store.one('SELECT value FROM meta WHERE key=?','sync:cursor:sync:om_root'));
  assert.equal(seen.length,500);
  const next=new Service(store,f,config);next.transport.thread=async()=>null;next.receiveEvent=service.receiveEvent;
  await next.reconcile();
  assert.equal(seen.length,520);assert.equal(new Set(seen).size,520);
  assert.deepEqual(seen,items.map(item=>item.message_id));
  assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:cursor:sync:om_root'),undefined);
  assert.ok(Number(store.one('SELECT value FROM meta WHERE key=?','sync:om_root').value)>Number(old));
  assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:error'),undefined);store.close();
});

test('a deleted overlap invalidates the cursor and preserves the original watermark for a rescan',async()=>{
  const f=new Feishu(config),now=Date.now(),items=Array.from({length:520},(_,i)=>text('om_'+i,now-(520-i)*1000,{root_id:'om_root'}));pages(f,items);
  const store=new Store(':memory:'),service=new Service(store,f,config);service.transport.thread=async()=>null;
  store.run('INSERT INTO sync_threads VALUES(?,?,?,?,?)',config.appId,config.chatId,'om_root','omt_root',now-600000);
  store.run('INSERT INTO meta VALUES(?,?)','sync:om_root',String(Math.floor((now-600000)/1000)));
  const old=store.one('SELECT value FROM meta WHERE key=?','sync:om_root').value;
  service.receiveEvent=async event=>{store.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',config.appId,event.id,config.chatId,null,event.sender,event.text,now);return {ignored:'test-intake'};};
  await service.reconcile();items.splice(0,1);await service.reconcile();
  assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:om_root').value,old);
  assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:cursor:sync:om_root'),undefined);
  assert.match(store.one('SELECT value FROM meta WHERE key=?','sync:error').value,/重扫/);store.close();
});

test('thread cutoff saves first future page and admits all later pages after restart',async()=>{
  const realNow=Date.now;let now=1800000100000;Date.now=()=>now;
  try{
    const old=Array.from({length:100},(_,i)=>text('om_old_'+i,now-(100-i)*1000,{root_id:'om_root'}));
    const future=Array.from({length:130},(_,i)=>text('om_future_'+i,now+(i+1)*1000,{root_id:'om_root'}));
    const items=[...old,...future],f=new Feishu(config);pages(f,items);
    const store=new Store(':memory:'),service=new Service(store,f,config);service.transport.thread=async()=>null;
    store.run('INSERT INTO sync_threads VALUES(?,?,?,?,?)',config.appId,config.chatId,'om_root','omt_root',now-300000);
    store.run('INSERT INTO meta VALUES(?,?)','sync:om_root',String(Math.floor((now-300000)/1000)));
    const seen=[];service.receiveEvent=async event=>{seen.push(event.id);store.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',
      config.appId,event.id,config.chatId,null,event.sender,event.text,Date.now());return {ignored:'test-intake'};};
    await service.reconcile();assert.deepEqual(seen,old.map(m=>m.message_id));
    assert.equal(JSON.parse(store.one('SELECT value FROM meta WHERE key=?','sync:tail:sync:om_root').value).pageToken,'100');
    now+=140000;const next=new Service(store,f,config);next.transport.thread=async()=>null;next.receiveEvent=service.receiveEvent;
    await next.reconcile();assert.deepEqual(seen,items.map(m=>m.message_id));store.close();
  }finally{Date.now=realNow;}
});

test('an actively advancing scan survives more than fifteen minutes from its original cutoff',async()=>{
  const realNow=Date.now;let now=1800000100000;Date.now=()=>now;
  try{
    const items=Array.from({length:1100},(_,i)=>text('om_'+i,now-(1100-i)*1000,{root_id:'om_root'}));
    const f=new Feishu(config);pages(f,items);const store=new Store(':memory:'),service=new Service(store,f,config);
    service.transport.thread=async()=>null;store.run('INSERT INTO sync_threads VALUES(?,?,?,?,?)',config.appId,config.chatId,'om_root','omt_root',now-1200000);
    store.run('INSERT INTO meta VALUES(?,?)','sync:om_root',String(Math.floor((now-1200000)/1000)));
    const seen=[];service.receiveEvent=async event=>{seen.push(event.id);store.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',
      config.appId,event.id,config.chatId,null,event.sender,event.text,Date.now());return {ignored:'test-intake'};};
    await service.reconcile();assert.equal(seen.length,500);
    now+=14*60*1000;await service.reconcile();assert.equal(seen.length,950);
    now+=14*60*1000;await service.reconcile();assert.equal(seen.length,1100);
    assert.deepEqual(seen,items.map(item=>item.message_id));assert.equal(store.one('SELECT value FROM meta WHERE key=?','sync:cursor:sync:om_root'),undefined);
    store.close();
  }finally{Date.now=realNow;}
});
