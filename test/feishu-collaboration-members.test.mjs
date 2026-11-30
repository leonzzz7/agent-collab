import test from 'node:test';
import assert from 'node:assert/strict';
import {Feishu} from '../lib/feishu.mjs';

const user=(id,name,extra={})=>({member_id:id,member_id_type:'open_id',name,is_agent:false,...extra});
const page=(items,has_more=false,extra={})=>({code:0,data:{items,has_more,...extra}});
function adapter({pages=[page([user('ou_kyle','Kyle')])],bots=[{bot_id:'ou_charlee',bot_name:'Charlee'}],request}={}){
  const f=Object.create(Feishu.prototype),calls=[];f.config={chatId:'oc_group'};let memberPage=0;
  f.client={request:async r=>{
    calls.push(structuredClone(r));
    if(request)return request(r,calls.length);
    return r.url.endsWith('/members/bots')?{code:0,data:{items:bots}}:pages[memberPage++];
  }};
  return {f,calls};
}

test('complete member pages and the app bot directory produce one typed, deduplicated recipient list',async()=>{
  const {f,calls}=adapter({pages:[
    page([user('ou_kyle','Kyle'),user('ou_gavin','Gavin')],true,{page_token:'next',member_total:3}),
    page([user('ou_gavin','Gavin'),user('ou_leon','Leon')],false,{member_total:3})
  ],bots:[{bot_id:'ou_charlee',bot_name:'Charlee'},{bot_id:'ou_charlee',bot_name:'Charlee'}]});
  assert.deepEqual(await f.participants('oc_group'),[
    {id:'ou_kyle',name:'Kyle',type:'user'},{id:'ou_gavin',name:'Gavin',type:'user'},
    {id:'ou_leon',name:'Leon',type:'user'},{id:'ou_charlee',name:'Charlee',type:'app'}
  ]);
  assert.equal(calls.length,3);assert.ok(calls.every(r=>r.method==='GET'));
  for(const r of calls.slice(0,2)){
    assert.equal(r.url,'/open-apis/im/v1/chats/oc_group/members');assert.equal(r.timeout,5000);
    assert.equal(r.params.member_id_type,'open_id');assert.equal(r.params.page_size,100);
  }
  assert.equal(calls[0].params.page_token,undefined);assert.equal(calls[1].params.page_token,'next');
  assert.equal(calls[2].url,'/open-apis/im/v1/chats/oc_group/members/bots');
});

test('membership truncation, malformed responses and incomplete page tokens never return a partial directory',async()=>{
  const cases=[
    [{code:999,data:{items:[],has_more:false}}],
    [{code:0,data:{items:'not-an-array',has_more:false}}],
    [{code:0,data:{items:[]}}],
    [page([],false,{trigger_security_conf_limit:true})],
    [page([],true)],
    [page([],true,{page_token:'   '})],
    [page([],true,{page_token:'same'}),page([],true,{page_token:'same'})],
  ];
  for(const pages of cases){
    const {f,calls}=adapter({pages});await assert.rejects(f.participants('oc_group'),/目录|分页/);
    assert.ok(calls.every(r=>!r.url.endsWith('/members/bots')));
  }
});

test('bounded pagination and declared member totals reject incomplete or changing snapshots',async()=>{
  const overflow=adapter({request:async(r,n)=>page([],true,{page_token:'page-'+n})});
  await assert.rejects(overflow.f.participants('oc_group'),/未完整/);assert.equal(overflow.calls.length,5);
  for(const pages of [
    [page([user('ou_kyle','Kyle')],false,{member_total:2})],
    [page([],false,{member_total:-1})],
    [page([],false,{member_total:'0'})],
    [page([user('ou_kyle','Kyle')],true,{member_total:2,page_token:'next'}),page([user('ou_gavin','Gavin')],false,{member_total:3})]
  ]){
    const {f}=adapter({pages});await assert.rejects(f.participants('oc_group'),/总数|未完整/);
  }
});

test('a user identity must be a named open_id human and cannot silently change within the directory',async()=>{
  for(const items of [
    [user('ou_kyle','Kyle',{member_id_type:'user_id'})],
    [user('cli_not_a_user','Kyle')],
    [user('ou_kyle','')],
    [user('ou_kyle','Kyle',{is_agent:true})],
    [user('ou_kyle','Kyle',{is_agent:'false'})],
    [null],
    [user('ou_kyle','Kyle'),user('ou_kyle','different person')],
  ]){
    const {f}=adapter({pages:[page(items)]});await assert.rejects(f.participants('oc_group'),/身份/);
  }
});

test('bot identity validation prevents human-app collisions and malformed bot names or IDs',async()=>{
  for(const bots of [
    [{bot_id:'cli_application',bot_name:'Charlee'}],
    [{bot_id:'ou_charlee'}],
    [{bot_id:'ou_charlee',bot_name:' '}],
    [{bot_id:'ou_kyle',bot_name:'Kyle'}],
    [{bot_id:'ou_charlee',bot_name:'Charlee'},{bot_id:'ou_charlee',bot_name:'Other'}],
    'not-an-array',
  ]){
    const {f}=adapter({bots});await assert.rejects(f.participants('oc_group'),/身份|目录/);
  }
});

test('member directory failures are redacted and a failed bot read does not produce human-only success',async()=>{
  const broken=adapter({request:async()=>{throw Error('PRIVATE_TOKEN_IN_NETWORK_ERROR');}});
  await assert.rejects(broken.f.participants('oc_group'),error=>error.message==='群成员目录读取失败');
  const missingBots=adapter({request:async r=>r.url.endsWith('/members/bots')?{code:999,data:{secret:'PRIVATE'}}:page([user('ou_kyle','Kyle')])});
  await assert.rejects(missingBots.f.participants('oc_group'),/无法读取群机器人身份/);
});

test('typed projection drops unrelated SDK fields and keeps the explicit group scope',async()=>{
  const source=page([user('ou_kyle','Kyle',{tenant_key:'PRIVATE_TENANT',unrelated:'PRIVATE_FIELD'})]);
  const {f,calls}=adapter({pages:[source],bots:[{bot_id:'ou_charlee',bot_name:'Charlee',secret:'PRIVATE_BOT_FIELD'}]});
  const scoped=f.forGroup('oc_other');
  const result=await scoped.participants('oc_other');
  assert.ok(calls.every(r=>r.url.startsWith('/open-apis/im/v1/chats/oc_other/')));
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_|tenant_key|unrelated|secret/);
  assert.equal(source.data.items[0].tenant_key,'PRIVATE_TENANT');
  assert.deepEqual(result.map(x=>Object.keys(x).sort()),[['id','name','type'],['id','name','type']]);
  const invalid=adapter();await assert.rejects(invalid.f.participants('ou_not_a_chat'),/有效群/);assert.equal(invalid.calls.length,0);
});

test('existing raw bots and owner membership methods keep their original behavior',async()=>{
  const bots=[{bot_id:'ou_charlee',bot_name:'Charlee'}],{f}=adapter({bots});
  assert.deepEqual(await f.bots('oc_group'),bots);
  assert.equal(await f.ownerMember('oc_group','ou_kyle'),true);
  assert.equal(await f.ownerMember('invalid','ou_kyle'),null);
  const empty=adapter({pages:[page([],false,{member_total:0})],bots:[]});
  assert.deepEqual(await empty.f.participants('oc_group'),[]);
});
