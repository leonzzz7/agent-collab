import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from '../lib/codex-bridge.mjs';

function fixture(t,mode='ok'){
  const dir=mkdtempSync(join(tmpdir(),'collab-review-')),bin=join(dir,'fake-codex'),trace=join(dir,'trace');
  writeFileSync(bin,`#!${process.execPath}
const {appendFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const record=x=>appendFileSync(process.env.TRACE,JSON.stringify(x)+'\\n');
const send=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);record(m);
 if(!m.method){
  send({method:'item/completed',params:{threadId:'review-thread',turnId:'review-turn',item:{id:'answer',type:'agentMessage',text:'{"reply":"review result","next":null,"ownerReport":null,"progress":null,"collaborationResults":null}'}}});
  send({method:'turn/completed',params:{threadId:'review-thread',turn:{id:'review-turn',status:'completed'}}});return;
 }
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{}}}});
 if(m.method==='thread/start')send({id:m.id,result:{thread:{id:'review-thread'},sandbox:{type:process.env.MODE==='unsupported'?'workspaceWrite':'readOnly',networkAccess:false},approvalPolicy:'never'}});
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'review-turn'}}});
  send({method:'turn/started',params:{threadId:'review-thread',turn:{id:'review-turn'}}});
  send({id:100,method:'item/tool/call',params:{threadId:'review-thread',turnId:process.env.MODE==='wrong-turn'?'other':'review-turn',tool:'project_file',arguments:{path:'safe'}}});
 }
});`,{mode:0o755});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,bin,env:{TRACE:trace,MODE:mode},records:()=>existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]};
}

function options(f,extra={}){
  return {peerReview:true,referenceOnly:true,config:{codexBin:f.bin,timeoutMs:5000,executionMode:'reviewed-autonomy'},env:f.env,...extra};
}

test('Baymax voice reaches human reviews and alert cards without entering peer protocols',async t=>{
  for(const [kind,humanReply,enabled] of [['conversation',true,true],['conversation',false,false],['alert',false,true]]){
    const f=fixture(t);
    await runConversation({runtime:'codex',project:f.dir},kind,'{}',options(f,{
      humanReply,config:{codexBin:f.bin,timeoutMs:5000,replyTone:'baymax'},
      createReviewTools:async()=>({call:async()=>({content:'safe'})})
    }));
    const start=f.records().find(x=>x.method==='thread/start').params;
    assert.equal(start.sandbox,'read-only');
    assert.equal(start.developerInstructions.includes('像大白一样'),enabled);
    assert.equal(start.developerInstructions.includes('大白式的语气'),humanReply);
    if(kind==='alert')assert.deepEqual(start.dynamicTools,[]);
  }
});

test('peer review uses a fresh project-scoped read-only thread and preserves the original session',async t=>{
  const f=fixture(t),calls=[];let saved=0;
  const createReviewTools=async project=>({tools:[{type:'function',name:'project_file',description:'read',inputSchema:{type:'object'}}],
    call:async(name,args)=>{calls.push({project,name,args});return {content:'safe'};}});
  const result=await runConversation({runtime:'codex',project:f.dir,session:'original-owner-session'},'conversation','review',
    options(f,{createReviewTools,reviewDefinitions:[{type:'function',name:'project_file',description:'read',inputSchema:{type:'object'}}],onSession:()=>saved++}));
  const records=f.records(),thread=records.find(x=>x.method==='thread/start'),turn=records.find(x=>x.method==='turn/start');
  assert.equal(result.completed,true);assert.equal(saved,0);assert.equal(records.some(x=>x.method==='thread/resume'),false);
  assert.equal(thread.params.ephemeral,true);assert.deepEqual(thread.params.environments,[]);
  assert.equal(thread.params.sandbox,'read-only');assert.equal(thread.params.approvalPolicy,'never');
  assert.equal(thread.params.config.features.shell_tool,false);assert.equal(thread.params.config.features.unified_exec,false);
  assert.deepEqual(turn.params.sandboxPolicy,{type:'readOnly',networkAccess:false});assert.deepEqual(turn.params.environments,[]);
  assert.equal(thread.params.dynamicTools[0].name,'project_file');
  assert.deepEqual(calls,[{project:realpathSync(f.dir),name:'project_file',args:{path:'safe'}}]);
  assert.equal(records.find(x=>x.id===100&&!x.method).result.success,true);
});

test('servers that fail to confirm read-only mode never start a review turn',async t=>{
  const f=fixture(t,'unsupported');let calls=0,saved=0;
  await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'owner-session'},'conversation','review',options(f,{
    createReviewTools:async()=>({tools:[],call:async()=>{calls++;}}),onSession:()=>saved++
  })),/未接受只读参考模式/);
  assert.equal(calls,0);assert.equal(saved,0);
  assert.equal(f.records().some(x=>x.method==='turn/start'),false);
});

test('tool calls from another turn cannot reach the project reader',async t=>{
  const f=fixture(t,'wrong-turn');let calls=0;
  await runConversation({runtime:'codex',project:f.dir},'conversation','review',options(f,{
    createReviewTools:async()=>({tools:[],call:async()=>{calls++;}})
  }));
  assert.equal(calls,0);assert.equal(f.records().find(x=>x.id===100&&!x.method).result.success,false);
});

test('alert analysis cannot inherit review tools, sessions or general output fields',async t=>{
  const f=fixture(t);let calls=0;
  const result=await runConversation({runtime:'codex',project:f.dir,session:'existing'},'alert','{}',options(f,{
    imageInputs:[{type:'image',url:'ignored'}],
    createReviewTools:async()=>{calls++;throw Error();},
  }));
  const records=f.records(),thread=records.find(x=>x.method==='thread/start').params;
  const turn=records.find(x=>x.method==='turn/start').params;
  assert.equal(calls,0);assert.equal(thread.ephemeral,true);
  assert.equal(thread.config.project_doc_max_bytes,0);
  assert.deepEqual(thread.dynamicTools,[]);assert.deepEqual(thread.environments,[]);
  assert.equal(thread.sandbox,'read-only');assert.equal(thread.approvalPolicy,'never');
  assert.equal(thread.config.features.shell_tool,false);assert.equal(thread.config.web_search,'disabled');
  assert.match(thread.developerInstructions,/只读告警值班助手/);
  assert.deepEqual(turn.input,[{type:'text',text:'{}'}]);
  assert.deepEqual(turn.sandboxPolicy,{type:'readOnly',networkAccess:false});
  assert.deepEqual(turn.outputSchema.required,['assessment','checks']);
  assert.deepEqual(turn.outputSchema.properties.checks.items.enum,['alertRules','metricTrend','rdsConnections','poolLimits']);
  assert.deepEqual(turn.outputSchema.properties.assessment.required,['cause','evidence','advice','verification','needsFix']);
  assert.equal(records.find(x=>x.id===100&&!x.method).result.success,false);
  assert.deepEqual(result.clientRequests,['item/tool/call']);
});
