import test from 'node:test';
import assert from 'node:assert/strict';
import {GroupAwarenessBuffer} from '../lib/group-awareness-buffer.mjs';

const at = 1_000_000;
const input = (overrides = {}) => ({app:'cli_a', chat:'oc_a', chatType:'group', id:'om_1',
  sender:'ou_sender', senderType:'user', created:at, root:null, parent:null, thread:null,
  mentioned:false, mentions:[], text:'不应被隐式使用', attachments:[], contentPartial:false, ...overrides});
const options = (publicText, source='platform-event') => ({source, publicText});
const snapshot = (buffer, chat='oc_a', before=at, after=0) => buffer.snapshot({app:'cli_a', chat, before, after});

test('requires an explicitly projected public body and never keeps hidden protocol or attachment keys', () => {
  const b=new GroupAwarenessBuffer({clock:()=>at});
  assert.equal(b.put(input(),{source:'platform-event'}).accepted,false);
  assert.equal(b.put(input({text:'hidden panel',attachments:[{type:'image',key:'img_secret'}]}),
    options('公开内容 [图片：img_secret]\n[agent-collab:v1]{"secret":"hidden"}')).accepted,true);
  const [row]=snapshot(b);
  assert.equal(row.text,'公开内容 [附件，未读取]');
  assert.equal(row.partial,true);
  assert.ok(!JSON.stringify(row).includes('hidden'));
  assert.ok(!JSON.stringify(row).includes('img_secret'));
});

test('isolates app and chat, forbids private messages and cross-chat reuse of a retained ID', () => {
  const b=new GroupAwarenessBuffer({clock:()=>at});
  assert.ok(b.put(input(),options('one')).accepted);
  assert.equal(b.put(input({chat:'oc_b'}),options('cross')).reason,'cross-chat-id');
  assert.equal(b.put(input({id:'om_private',chatType:'p2p'}),options('private')).accepted,false);
  assert.ok(b.put(input({app:'cli_b',chat:'oc_b',id:'om_1'}),options('another app')).accepted);
  assert.ok(b.put(input({chat:'oc_b',id:'om_2'}),options('other group')).accepted);
  assert.deepEqual(snapshot(b).map(x=>x.text),['one']);
  assert.deepEqual(snapshot(b,'oc_b').map(x=>x.text),['other group']);
  assert.deepEqual(b.snapshot({app:'cli_b',chat:'oc_b',before:at}).map(x=>x.text),['another app']);
  assert.equal(b.remove({app:'cli_a',chat:'oc_b',id:'om_1'}),false);
  assert.equal(snapshot(b).length,1);
});

test('merges duplicate live and history records without losing live mention evidence', () => {
  const b=new GroupAwarenessBuffer({clock:()=>at});
  const live=input({mentioned:true,mentions:[{id:'ou_bot',name:'Baymax'}]});
  assert.ok(b.put(live,options('正文')).accepted);
  const old={...live,source:'platform-history',mentioned:false,mentions:[],root:'om_root',parent:'om_parent',thread:'omt_thread'};
  assert.equal(b.put(old,options('正文','platform-history')).duplicate,true);
  const [row]=snapshot(b);
  assert.equal(row.root,'om_root');assert.equal(row.parent,'om_parent');assert.equal(row.thread,'omt_thread');
  assert.equal(row.mentioned,true);assert.deepEqual(row.mentions,[{id:'ou_bot',name:'Baymax'}]);
  assert.deepEqual(row.sources,['platform-event','platform-history']);
  row.mentions[0].name='mutated';
  assert.equal(snapshot(b)[0].mentions[0].name,'Baymax');
  assert.equal(b.put({...live,sender:'ou_other'},options('正文')).reason,'conflict');
  assert.equal(b.put({...live,root:'om_other'},options('正文')).reason,'conflict');
  assert.equal(snapshot(b).length,1);
});

test('bounds time, future inputs, capacity and requested snapshot window', () => {
  let now=at;const b=new GroupAwarenessBuffer({clock:()=>now,ttlMs:1000,capacity:2,maxGroups:1});
  assert.equal(b.put(input({created:at-1001}),options('expired')).reason,'time');
  assert.equal(b.put(input({created:at+30001}),options('future')).reason,'time');
  for(const [n,offset] of [[1,-900],[2,-500],[3,-100]])assert.ok(b.put(input({id:'om_'+n,created:at+offset}),options(String(n))).accepted);
  assert.deepEqual(snapshot(b).map(x=>x.text),['2','3']);
  assert.deepEqual(snapshot(b,'oc_a',at-200).map(x=>x.text),['2']);
  assert.equal(b.put(input({chat:'oc_other',id:'om_4'}),options('not cached')).reason,'group-capacity');
  assert.throws(()=>snapshot(b,'oc_a',0),/范围/);
  now=at+800;
  assert.deepEqual(snapshot(b,'oc_a',now).map(x=>x.text),['3']);
  now=at+1001;
  assert.equal(snapshot(b,'oc_a',now).length,0);
  assert.ok(b.put(input({chat:'oc_other',id:'om_4',created:now}),options('new group')).accepted);
});

test('verified reread updates monotonically; removal and clearing stay scoped', () => {
  const b=new GroupAwarenessBuffer({clock:()=>at});
  b.put(input({root:'om_root',revision:10,mentioned:true,mentions:[{id:'ou_bot',name:'Baymax'}]}),options('old'));
  b.put(input({chat:'oc_b',id:'om_2'}),options('keep'));
  assert.equal(b.update(input({root:'om_root'}),{revision:9,publicText:'stale'}).reason,'conflict');
  assert.equal(b.update(input({root:'om_root'}),{revision:11,publicText:'edited'}).accepted,true);
  assert.equal(snapshot(b)[0].text,'edited');
  assert.equal(snapshot(b)[0].mentioned,false);
  assert.equal(snapshot(b)[0].partial,true);
  assert.deepEqual(snapshot(b)[0].sources,['platform-read']);
  assert.equal(b.update(input({root:'om_root'}),{revision:11,publicText:'older'}).reason,'conflict');
  assert.equal(b.update(input({root:'om_other'}),{revision:12,publicText:'forged'}).reason,'conflict');
  assert.equal(b.update(input({sender:'ou_other',root:'om_root'}),{revision:12,publicText:'forged'}).reason,'conflict');
  assert.equal(b.update(input({chat:'oc_b',id:'om_2'}),{revision:12,publicText:'unknown order'}).reason,'unknown-revision');
  assert.equal(b.remove({app:'cli_a',chat:'oc_a',id:'om_1'}),false,'a deletion must be independently verified');
  assert.ok(b.remove({app:'cli_a',chat:'oc_a',id:'om_1',verifiedDeleted:true}));
  assert.equal(b.update(input({root:'om_root'}),{revision:3,publicText:'late'}).reason,'missing');
  assert.equal(b.put(input({root:'om_root'}),options('old','platform-history')).reason,'deleted');
  assert.equal(snapshot(b).length,0);
  assert.equal(b.clear({app:'cli_a',chat:'oc_a'}),true);
  assert.equal(snapshot(b,'oc_b').length,1);
  assert.equal(b.clear({app:'cli_a',chat:'oc_b'}),true);
});

test('bounded deletion tombstones block late history and expire or clear with their group', () => {
  let now=at;
  const b=new GroupAwarenessBuffer({clock:()=>now,ttlMs:1000,capacity:2});
  assert.ok(b.put(input(),options('original')).accepted);
  assert.equal(b.remove({app:'cli_a',chat:'oc_b',id:'om_1',verifiedDeleted:true}),false);
  assert.equal(b.remove({app:'cli_a',chat:'oc_a',id:'om_1',verifiedDeleted:true}),true);
  assert.equal(b.put(input(),options('late','platform-history')).reason,'deleted');
  assert.equal(b.put(input({chat:'oc_b'}),options('wrong scope')).reason,'cross-chat-id');
  // The platform can verify a deletion before the message was cached.
  assert.equal(b.remove({app:'cli_a',chat:'oc_a',id:'om_2',verifiedDeleted:true}),true);
  assert.equal(b.put(input({id:'om_2'}),options('late','platform-history')).reason,'deleted');
  assert.ok(b.put(input({chat:'oc_b',id:'om_other'}),options('other group')).accepted);
  // A full tombstone set seals only this group, rather than evicting a still
  // relevant deletion and allowing history to reintroduce its contents.
  assert.equal(b.remove({app:'cli_a',chat:'oc_a',id:'om_3',verifiedDeleted:true}),true);
  assert.equal(b.put(input({id:'om_new'}),options('new')).reason,'deletion-capacity');
  assert.equal(snapshot(b,'oc_b').length,1);
  now=at+31001;
  assert.ok(b.put(input({id:'om_new',created:now}),options('after expiry')).accepted);
  assert.ok(b.remove({app:'cli_a',chat:'oc_a',id:'om_new',verifiedDeleted:true}));
  assert.equal(b.clear({app:'cli_a',chat:'oc_a'}),true);
  assert.ok(b.put(input({id:'om_new',created:now}),options('after clear')).accepted);
});

test('rejects malformed platform identity and marks incomplete projections', () => {
  const b=new GroupAwarenessBuffer({clock:()=>at,maxText:3});
  for(const override of [{app:'bad'},{chat:'bad'},{id:'bad'},{sender:'bad'},
    {senderType:'local'},{root:'bad'},{parent:'bad'},{thread:'bad'},{created:0},{mentioned:'yes'},
    {source:'private'}, {mentions:'bad'}, {privateReply:true},{sourceChat:'oc_other'},
    {sourceChatType:'p2p'}, {revision:0}]) {
    assert.equal(b.put(input(override),options('text')).accepted,false,JSON.stringify(override));
  }
  assert.equal(b.put(input(),options('text','local-cli')).reason,'source');
  assert.ok(b.put(input({mentions:[{id:'bad'}],contentPartial:true}),options('1234')).accepted);
  assert.deepEqual(snapshot(b).map(({text,partial,mentions})=>({text,partial,mentions})),
    [{text:'123',partial:true,mentions:[]}]);
});

test('a tombstone outlives a deleted message at the maximum accepted future clock skew',()=>{
  let now=at;const b=new GroupAwarenessBuffer({clock:()=>now,ttlMs:1000});
  const future=input({created:at+30000});
  assert.ok(b.put(future,options('visible')).accepted);
  assert.ok(b.remove({app:'cli_a',chat:'oc_a',id:'om_1',verifiedDeleted:true}));
  now=at+31000;
  assert.equal(b.put(future,options('stale','platform-history')).reason,'deleted');
  now++;
  assert.equal(b.put(future,options('stale','platform-history')).reason,'time');
  b.stop();
});

test('a quiet cache is periodically pruned and can be stopped',async()=>{
  let now=at;const b=new GroupAwarenessBuffer({clock:()=>now,ttlMs:20});
  assert.ok(b.put(input(),options('temporary')).accepted);
  now=at+21;
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(b.scopes.size,0);
  b.stop();assert.equal(b.index.size,0);
});
