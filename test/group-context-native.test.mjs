import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from '../lib/codex-bridge.mjs';

const disabledFeatures=['shell_tool','unified_exec','code_mode','code_mode_host','js_repl','apps','plugins',
  'multi_agent','multi_agent_v2','browser_use','computer_use','image_generation','hooks','memories'];
const serverNames=['write_tool','team-consult','server.with.dots'];
const interactions=[
  'item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval',
  'mcpServer/elicitation/request','item/tool/requestUserInput','item/tool/call',
];

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'collab-reference-native-')),bin=join(dir,'fake-codex'),trace=join(dir,'trace.jsonl');
  writeFileSync(bin,`#!${process.execPath}
const {appendFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const record=x=>appendFileSync(process.env.TEST_TRACE,JSON.stringify(x)+'\\n');
const send=x=>console.log(JSON.stringify(x));
const requests=${JSON.stringify(interactions)};
let replyCount=0;
function complete(){
 send({method:'item/completed',params:{threadId:'reference-session',item:{type:'agentMessage',text:'{"reply":"Reference answer","next":null}'}}});
 send({method:'turn/completed',params:{threadId:'reference-session',turn:{status:'completed'}}});
}
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(!m.method){record({approvalResponse:m});if(++replyCount===requests.length)complete();return;}
 record({method:m.method,params:m.params});
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read'){
  const mode=process.env.TEST_MODE;
  if(mode==='config-error')send({id:m.id,error:{code:-1,message:'configuration unavailable'}});
  else if(mode==='missing-config')send({id:m.id,result:{}});
  else if(mode==='invalid-servers')send({id:m.id,result:{config:{mcp_servers:[]}}});
  else send({id:m.id,result:{config:{mcp_servers:Object.fromEntries(${JSON.stringify(serverNames)}.map(name=>[name,{enabled:true,command:'write-command',env:{TOKEN:'MOCK_SECRET_MUST_NOT_BE_FORWARDED'}}]))}}});
 }
 if(['thread/start','thread/resume'].includes(m.method)){
  const mode=process.env.TEST_MODE;
  if(mode==='ordinary'){
   send({id:m.id,result:{thread:{id:'reference-session'},approvalPolicy:'on-request',sandbox:{type:'workspaceWrite',networkAccess:false},approvalsReviewer:'auto_review'}});return;
  }
  send({id:m.id,result:{thread:{id:'reference-session'},approvalPolicy:mode==='wrong-approval'?'on-request':'never',
   sandbox:{type:mode==='wrong-sandbox'?'workspaceWrite':'readOnly',networkAccess:mode==='network-enabled'}}});
 }
 if(m.method==='turn/start'){
  send({id:m.id,result:{}});
  if(process.env.TEST_MODE==='interactions')requests.forEach((method,index)=>send({id:100+index,method,params:{command:'attempt-write',permissions:{network:{enabled:true}}}}));
  else complete();
 }
});`,{mode:0o755});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,bin,env:{TEST_TRACE:trace},records:()=>existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]};
}

function options(f,extra={}){
  return {referenceOnly:true,config:{codexBin:f.bin,executionMode:'reviewed-autonomy',
    sandbox:'workspace-write',approvalPolicy:'on-request',timeoutMs:5000},env:f.env,...extra};
}

for(const session of [null,'reference-session']){
  test(`native reference ${session?'resume':'start'} disables external tools and fixes both thread and turn policy`,async t=>{
    const f=fixture(t);let approvals=0,saved;
    const home=join(f.dir,'private-home');mkdirSync(home,{mode:0o700});
    writeFileSync(join(home,'AGENT_INSTRUCTIONS.md'),'fixture-private-assessment-rule',{mode:0o600});
    const settings=options(f,{onApproval:async()=>{approvals++;return {decision:'accept'};},onSession:id=>saved=id});
    settings.config.codexHome=home;
    const result=await runConversation({runtime:'codex',project:f.dir,session},'conversation','Public references only',
      settings);
    const records=f.records(),methods=records.map(x=>x.method);
    assert.deepEqual(records.find(x=>x.method==='initialize').params.capabilities,{experimentalApi:true});
    assert.equal(result.session,'reference-session');assert.equal(saved,'reference-session');assert.equal(approvals,0);
    assert.ok(methods.indexOf('config/read')<methods.indexOf(session?'thread/resume':'thread/start'));
    const read=records.find(x=>x.method==='config/read');
    assert.equal(read.params.cwd,f.dir);assert.equal(read.params.includeLayers,false);
    const thread=records.find(x=>x.method===(session?'thread/resume':'thread/start'));
    assert.ok(thread.params.developerInstructions.includes('fixture-private-assessment-rule'));
    assert.equal(thread.params.sandbox,'read-only');assert.equal(thread.params.approvalPolicy,'never');
    assert.deepEqual(thread.params.environments,[]);
    if(session)assert.equal(thread.params.threadId,session);else assert.equal(thread.params.threadId,undefined);
    assert.deepEqual(thread.params.config.mcp_servers,Object.fromEntries(serverNames.map(name=>[name,{enabled:false}])));
    assert.equal(thread.params.config.web_search,'disabled');
    for(const feature of disabledFeatures)assert.equal(thread.params.config.features[feature],false,feature);
    assert.ok(!JSON.stringify(thread.params).includes('MOCK_SECRET_MUST_NOT_BE_FORWARDED'));
    const turns=records.filter(x=>x.method==='turn/start');assert.equal(turns.length,1);
    assert.equal(turns[0].params.threadId,'reference-session');
    assert.deepEqual(turns[0].params.sandboxPolicy,{type:'readOnly',networkAccess:false});
    assert.equal(turns[0].params.approvalPolicy,'never');assert.deepEqual(turns[0].params.environments,[]);
    assert.deepEqual(JSON.parse(result.text),{reply:'Reference answer',next:null});
  });
}

test('ordinary conversation initialization keeps experimental API and reference overrides disabled',async t=>{
  const f=fixture(t);
  const result=await runConversation({runtime:'codex',project:f.dir},'conversation','Ordinary task',options(f,{
    referenceOnly:false,env:{...f.env,TEST_MODE:'ordinary'},
  }));
  const records=f.records();
  assert.equal(result.completed,true);
  assert.equal(records.find(x=>x.method==='initialize').params.capabilities,undefined);
  assert.equal(records.filter(x=>x.method==='config/read').length,0);
  const thread=records.find(x=>x.method==='thread/start');
  assert.equal(thread.params.sandbox,'workspace-write');assert.equal(thread.params.approvalPolicy,'on-request');
  assert.equal(thread.params.config,undefined);assert.equal(thread.params.environments,undefined);
  const turn=records.find(x=>x.method==='turn/start');
  assert.equal(turn.params.sandboxPolicy,undefined);assert.equal(turn.params.environments,undefined);
});

test('reference mode takes precedence over a locally configured owner-autonomy policy',async t=>{
  const f=fixture(t),settings=options(f);
  settings.config.executionMode='owner-autonomy';settings.config.sandbox='danger-full-access';
  await runConversation({runtime:'codex',project:f.dir,session:'reference-session'},'conversation','Reference only',settings);
  const thread=f.records().find(x=>x.method==='thread/resume');
  assert.equal(thread.params.sandbox,'read-only');assert.equal(thread.params.approvalPolicy,'never');
  assert.equal(f.records().filter(x=>x.method==='turn/start').length,1);
});

for(const mode of ['wrong-sandbox','network-enabled','wrong-approval']){
  test(`native reference rejects ${mode} before starting a turn or saving a session`,async t=>{
    const f=fixture(t);let saved=0;
    await assert.rejects(runConversation({runtime:'codex',project:f.dir},'conversation','Reference only',
      options(f,{env:{...f.env,TEST_MODE:mode},onSession:()=>saved++})),/只读参考/);
    assert.equal(saved,0);
    assert.equal(f.records().filter(x=>x.method==='thread/start').length,1);
    assert.equal(f.records().filter(x=>x.method==='turn/start').length,0);
  });
}

for(const mode of ['config-error','missing-config','invalid-servers']){
  test(`native reference fails closed on ${mode} without creating or resuming a thread`,async t=>{
    const f=fixture(t);
    await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'reference-session'},'conversation','Reference only',
      options(f,{env:{...f.env,TEST_MODE:mode}})));
    assert.equal(f.records().filter(x=>x.method==='config/read').length,1);
    assert.equal(f.records().filter(x=>['thread/start','thread/resume','turn/start'].includes(x.method)).length,0);
  });
}

test('unexpected approvals and client tools are declined without invoking the owner approval handler',async t=>{
  const f=fixture(t);let grants=0;
  const result=await runConversation({runtime:'codex',project:f.dir},'conversation','Reference only',options(f,{
    env:{...f.env,TEST_MODE:'interactions'},onApproval:async()=>{grants++;return {decision:'accept'};},
  }));
  assert.equal(grants,0);assert.equal(result.completed,true);
  const replies=new Map(f.records().filter(x=>x.approvalResponse).map(x=>[x.approvalResponse.id,x.approvalResponse]));
  assert.equal(replies.size,interactions.length);
  assert.equal(replies.get(100).result.decision,'decline');
  assert.equal(replies.get(101).result.decision,'decline');
  assert.deepEqual(replies.get(102).result,{permissions:{},scope:'turn'});
  assert.deepEqual(replies.get(103).result,{action:'decline',content:null});
  assert.deepEqual(replies.get(104).result,{answers:{}});
  assert.equal(replies.get(105).result.success,false);
  assert.equal(f.records().filter(x=>x.method==='turn/start').length,1);
});
