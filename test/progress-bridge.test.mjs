import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation,conversationOutputSchema} from '../lib/codex-bridge.mjs';

function fixture(mode){
  const dir=mkdtempSync(join(tmpdir(),'collab-progress-bridge-')),bin=join(dir,'fake-codex'),log=join(dir,'protocol.jsonl');
  writeFileSync(log,'');
  writeFileSync(bin,`#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const mode=${JSON.stringify(mode)},log=${JSON.stringify(log)},threadId='progress-thread',turnId='progress-turn';
const record=x=>appendFileSync(log,JSON.stringify(x)+'\\n');
const send=x=>console.log(JSON.stringify(x));
const item=(method,item,ids={threadId,turnId})=>send({method,params:{...ids,item}});
const final=()=>item('item/completed',{id:'final',type:'agentMessage',phase:'final_answer',text:'{"reply":"Verified stage","next":null,"ownerReport":null}'});
const end=status=>send({method:'turn/completed',params:{threadId,turn:{id:turnId,status}}});
process.on('SIGTERM',()=>{record({method:'SIGTERM'});setTimeout(()=>{record({method:'exit'});process.exit(0);},30);});
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.method)record({method:m.method,params:m.params});
 else{record({approvalResponse:m});return;}
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read'){
  if(mode==='recovery-config-error')send({id:m.id,error:{code:-1,message:'config unavailable'}});
  else if(mode==='recovery-missing-config')send({id:m.id,result:{}});
  else if(mode==='recovery-invalid-servers')send({id:m.id,result:{config:{mcp_servers:[]}}});
  else send({id:m.id,result:{config:{mcp_servers:{write_server:{enabled:true,command:'PRIVATE MCP COMMAND',env:{SECRET:'PRIVATE MCP SECRET'}},'server.with.dots':{enabled:true}}}}});
 }
 if(['thread/start','thread/resume'].includes(m.method)){
  const recovering=mode.startsWith('recovery')||mode==='reference-priority';
  const sandbox=recovering?{type:mode==='recovery-wrong-sandbox'?'workspaceWrite':'readOnly',networkAccess:mode==='recovery-network-enabled'}:{type:'workspaceWrite'};
  send({id:m.id,result:{thread:{id:threadId},model:'fixture-model',sandbox,
   approvalPolicy:recovering&&mode!=='recovery-wrong-approval'?'never':'on-request',approvalsReviewer:'auto_review'}});
 }
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:turnId}}});send({method:'turn/started',params:{threadId,turn:{id:turnId}}});
  send({method:'turn/completed',params:{threadId,turn:{id:'other-turn',status:'completed'}}});
  item('item/started',{id:'foreign',type:'commandExecution',command:'PRIVATE COMMAND'}, {threadId:'other-thread',turnId});
  item('item/started',{id:'foreign-turn',type:'commandExecution',command:'PRIVATE COMMAND'}, {threadId,turnId:'other-turn'});
  item('item/started',{id:'command',type:'commandExecution',command:'PRIVATE COMMAND',aggregatedOutput:'PRIVATE OUTPUT'});
  if(mode==='recovery-interactions')send({id:99,method:'item/commandExecution/requestApproval',params:{command:'write-attempt'}});
  if(['complete','callback-error','reference-priority','ordinary-policy'].includes(mode)||mode.startsWith('recovery'))setTimeout(()=>{
   item('item/completed',{id:'command',type:'commandExecution',status:'completed',exitCode:0,command:'PRIVATE COMMAND',aggregatedOutput:'PRIVATE OUTPUT'});
   item('item/completed',{id:'invalid',type:'agentMessage',text:'{"reply":12}'});final();end('completed');
  },10);
 }
 if(m.method==='turn/steer'){
  send({id:m.id,result:{turnId}});
  if(mode==='steer'){
   item('item/completed',{id:'command',type:'commandExecution',status:'completed',exitCode:0});final();end('completed');
  }
 }
 if(m.method==='turn/interrupt'){
  send({id:m.id,result:{}});
  if(mode==='uncooperative')return;
  setTimeout(()=>{
   item('item/completed',{id:'command',type:'commandExecution',status:'completed',exitCode:0});
   final();
   if(mode==='tail-stale')item('item/started',{id:'later-operation',type:'commandExecution'});
   end(['tail-completed','tail-stale'].includes(mode)?'completed':'interrupted');
  },20);
 }
});
`,{mode:0o755});
  return {dir,bin,read:()=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse),
    close:()=>rmSync(dir,{recursive:true,force:true})};
}
const task=f=>({runtime:'codex',project:f.dir,session:'progress-thread'});
const gone=pid=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}};

test('accepted native tool progress and final candidates persist without private commands or unrelated turns',async()=>{
 const f=fixture('complete'),progress=[],finals=[],executor=[];
 try{
  const result=await runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:2000},
   onProgress:x=>progress.push(x),onFinal:x=>finals.push(x),onExecutor:x=>executor.push(x)});
  assert.equal(result.completed,true);assert.equal(progress.length,2);assert.equal(finals.length,1);
  assert.deepEqual(progress.map(x=>x.steps[0].status),['unknown','completed']);
  assert.doesNotMatch(JSON.stringify(progress),/PRIVATE|foreign|commandExecution/);
  assert.equal(JSON.parse(finals[0].text).reply,'Verified stage');assert.equal(finals[0].session,'progress-thread');
  assert.deepEqual(executor.map(x=>x.state),['running','closed']);assert.ok(gone(executor[0].pid));
 }finally{f.close();}
});

test('one soft reminder steers the active turn before the unchanged hard deadline',async()=>{
 const f=fixture('steer');
 try{
  const r=await runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:1000},softReminder:'Save this stage now.'});
  assert.equal(r.completed,true);
  const calls=f.read().filter(x=>x.method==='turn/steer');assert.equal(calls.length,1);
  assert.deepEqual(calls[0].params,{threadId:'progress-thread',expectedTurnId:'progress-turn',input:[{type:'text',text:'Save this stage now.'}]});
  assert.equal(f.read().some(x=>x.method==='turn/interrupt'),false);
 }finally{f.close();}
});

test('hard timeout preserves interrupt tail progress and final candidate, then rejects only after executor exit',async()=>{
 const f=fixture('timeout'),progress=[],finals=[],executor=[];
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700},softReminder:'Checkpoint.',
   onProgress:x=>progress.push(x),onFinal:x=>finals.push(x),onExecutor:x=>executor.push(x)}),e=>{
    assert.equal(e.code,'AGENT_TIMEOUT');assert.equal(e.executorExited,true);assert.equal(e.completedResult,undefined);
    assert.equal(e.presentation.steps[0].status,'completed');assert.ok(gone(executor[0].pid));return true;
   });
  assert.equal(progress.length,2);assert.equal(finals.length,1);assert.deepEqual(executor.map(x=>x.state),['running','closed']);
  assert.equal(f.read().filter(x=>x.method==='turn/interrupt').length,1);
 }finally{f.close();}
});

test('completion arriving during timeout grace remains a timeout with a separately retained completed result',async()=>{
 const f=fixture('tail-completed');
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700}}),e=>{
   assert.equal(e.code,'AGENT_TIMEOUT');assert.equal(e.executorExited,true);assert.equal(e.completedResult.completed,true);
   assert.equal(JSON.parse(e.completedResult.text).reply,'Verified stage');return true;
  });
 }finally{f.close();}
});

test('an interrupt acknowledgement cannot hold the timeout open without a terminal turn event',async()=>{
 const f=fixture('uncooperative'),started=Date.now();let pid;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700},
   onExecutor:x=>{if(x.state==='running')pid=x.pid;}}),e=>{
    assert.equal(e.code,'AGENT_TIMEOUT');assert.equal(e.executorExited,true);assert.ok(gone(pid));return true;
   });
  assert.ok(Date.now()-started>=4000);assert.ok(Date.now()-started<6500);
 }finally{f.close();}
});

test('later tool activity invalidates an earlier JSON candidate for completed timeout recovery',async()=>{
 const f=fixture('tail-stale');let candidates=0;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700},onFinal:()=>{candidates++;}}),e=>{
   assert.equal(e.code,'AGENT_TIMEOUT');assert.equal(e.completedResult,undefined);assert.equal(e.executorExited,true);return true;
  });
  assert.equal(candidates,1);
 }finally{f.close();}
});

test('explicit cancellation retains its own cause and cannot become automatic timeout recovery',async()=>{
 const f=fixture('cancel'),controller=new AbortController();let pid;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:2000},signal:controller.signal,
   onExecutor:x=>{if(x.state==='running')pid=x.pid;},onProgress:x=>{if(x.steps[0].status==='unknown')controller.abort();}}),e=>{
    assert.equal(e.code,'AGENT_CANCELLED');assert.equal(e.executorExited,true);assert.ok(gone(pid));return true;
   });
 }finally{f.close();}
});

test('checkpoint persistence failures stop execution without a successful return or unhandled rejection',async()=>{
 for(const asynchronous of [false,true]){
  const f=fixture('callback-error');
  try{
   await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:2000},
    onProgress:()=>{if(asynchronous)return Promise.reject(Error('PRIVATE DATABASE DETAILS'));throw Error('PRIVATE DATABASE DETAILS');}}),e=>{
     assert.equal(e.code,'AGENT_PROGRESS_SAVE_FAILED');assert.equal(e.executorExited,true);assert.doesNotMatch(e.message,/PRIVATE/);return true;
    });
  }finally{f.close();}
 }
});

test('timeout waits for asynchronous tail checkpoints before persisting executor closure',async()=>{
 const f=fixture('timeout');let finalSaved=false,closedSawFinal=false;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700},
   onFinal:async()=>{await new Promise(resolve=>setTimeout(resolve,150));finalSaved=true;},
   onExecutor:x=>{if(x.state==='closed')closedSawFinal=finalSaved;}
  }),e=>{assert.equal(e.code,'AGENT_TIMEOUT');assert.equal(e.executorExited,true);return true;});
  assert.equal(finalSaved,true);assert.equal(closedSawFinal,true);
 }finally{f.close();}
});

test('asynchronous tail save failure replaces timeout with a storage failure after process exit',async()=>{
 const f=fixture('timeout');let pid;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:700},
   onProgress:async x=>{if(x.steps[0].status==='completed'){await new Promise(resolve=>setTimeout(resolve,150));throw Error('PRIVATE STORAGE DETAILS');}},
   onExecutor:x=>{if(x.state==='running')pid=x.pid;}
  }),e=>{assert.equal(e.code,'AGENT_PROGRESS_SAVE_FAILED');assert.equal(e.executorExited,true);assert.ok(gone(pid));assert.doesNotMatch(e.message,/PRIVATE/);return true;});
 }finally{f.close();}
});

test('executor persistence failure prevents a native turn from starting and still confirms process exit',async()=>{
 const f=fixture('timeout');let pid;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:2000},onExecutor:x=>{
   if(x.state==='running'){pid=x.pid;throw Error('storage unavailable');}
  }}),e=>{assert.equal(e.code,'AGENT_PROGRESS_SAVE_FAILED');assert.equal(e.executorExited,true);assert.ok(gone(pid));return true;});
  assert.equal(f.read().some(x=>x.method==='turn/start'),false);
 }finally{f.close();}
});

test('failure to persist a closed executor cannot be returned as successful work',async()=>{
 const f=fixture('complete');let pid;
 try{
  await assert.rejects(runConversation(task(f),'conversation','work',{config:{codexBin:f.bin,timeoutMs:2000},onExecutor:x=>{
   pid=x.pid;if(x.state==='closed')throw Error('closed receipt unavailable');
  }}),e=>{assert.equal(e.code,'AGENT_PROGRESS_SAVE_FAILED');assert.equal(e.executorExited,true);assert.ok(gone(pid));return true;});
 }finally{f.close();}
});

test('the approved nullable progress schema preserves the existing collaboration contract',()=>{
 assert.deepEqual(conversationOutputSchema.required,['reply','next','ownerReport','progress','collaborationResults']);
 assert.deepEqual(conversationOutputSchema.properties.progress,{
  type:['object','null'],properties:{
   status:{type:'string',enum:['continue','complete','blocked']},summary:{type:'string'},
   completed:{type:'array',items:{type:'object',properties:{step:{type:'string'},evidence:{type:'string'}},required:['step','evidence'],additionalProperties:false}},
   remaining:{type:'array',items:{type:'string'}},uncertain:{type:'array',items:{type:'string'}}
  },required:['status','summary','completed','remaining','uncertain'],additionalProperties:false
 });
 assert.deepEqual(conversationOutputSchema.properties.next.required,['recipient','body','channel','chat','recipients']);
 assert.deepEqual(conversationOutputSchema.properties.collaborationResults.items.properties.disposition.enum,['reply','owner-needed','no-action']);
 assert.deepEqual(conversationOutputSchema.properties.ownerReport.required,['reason','result','remaining','nextStep']);
 assert.equal(conversationOutputSchema.additionalProperties,false);
});

for(const session of [undefined,'progress-thread']){
 test(`reconciliation ${session?'resumes':'starts'} a read-only thread while retaining CLI tools and isolating external tools`,async()=>{
  const f=fixture('recovery');let approvals=0;
  try{
   const r=await runConversation({...task(f),session},'conversation','Reconcile known progress',{recovery:true,
    config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:2000},onApproval:()=>{approvals++;return {decision:'accept'};}});
   assert.equal(r.session,'progress-thread');assert.equal(approvals,0);
   const records=f.read(),thread=records.find(x=>x.method===(session?'thread/resume':'thread/start')),turn=records.find(x=>x.method==='turn/start');
   assert.equal(thread.params.sandbox,'read-only');assert.equal(thread.params.approvalPolicy,'never');
   assert.equal(thread.params.threadId,session);assert.equal(thread.params.environments,undefined);
   assert.deepEqual(thread.params.config.mcp_servers,{write_server:{enabled:false},'server.with.dots':{enabled:false}});
   for(const key of ['apps','plugins','multi_agent','multi_agent_v2','browser_use','in_app_browser','computer_use','image_generation','hooks'])assert.equal(thread.params.config.features[key],false,key);
   for(const key of ['shell_tool','unified_exec','code_mode','code_mode_host','js_repl'])assert.notEqual(thread.params.config.features[key],false,key);
   assert.doesNotMatch(JSON.stringify(thread.params),/PRIVATE MCP/);
   assert.deepEqual(turn.params.sandboxPolicy,{type:'readOnly',networkAccess:true});assert.equal(turn.params.approvalPolicy,'never');
   assert.equal(turn.params.environments,undefined,'recovery must retain the local CLI execution environment');
   assert.deepEqual(turn.params.outputSchema,conversationOutputSchema);
  }finally{f.close();}
 });
}

test('reference-only rules take precedence over recovery and keep CLI and network disabled',async()=>{
 const f=fixture('reference-priority');
 try{
  await runConversation(task(f),'conversation','Answer only',{referenceOnly:true,recovery:true,config:{codexBin:f.bin,executionMode:'owner-autonomy',timeoutMs:2000}});
  const records=f.read(),thread=records.find(x=>x.method==='thread/resume'),turn=records.find(x=>x.method==='turn/start');
  for(const key of ['shell_tool','unified_exec','code_mode','code_mode_host','js_repl'])assert.equal(thread.params.config.features[key],false,key);
  assert.deepEqual(turn.params.sandboxPolicy,{type:'readOnly',networkAccess:false});assert.equal(turn.params.approvalPolicy,'never');
 }finally{f.close();}
});

test('a normal resumed turn explicitly restores the configured execution policy after reconciliation',async()=>{
 const before=fixture('recovery'),after=fixture('ordinary-policy');
 try{
  const r=await runConversation(task(before),'conversation','Read state',{recovery:true,config:{codexBin:before.bin,executionMode:'reviewed-autonomy',timeoutMs:2000}});
  await runConversation({...task(after),session:r.session},'conversation','Continue remaining work',{
   config:{codexBin:after.bin,executionMode:'reviewed-autonomy',timeoutMs:2000}});
  const records=after.read(),thread=records.find(x=>x.method==='thread/resume'),turn=records.find(x=>x.method==='turn/start');
  assert.equal(thread.params.threadId,r.session);assert.equal(thread.params.sandbox,'workspace-write');
  assert.equal(thread.params.approvalPolicy,'on-request');assert.equal(thread.params.approvalsReviewer,'auto_review');
  assert.equal(thread.params.config,undefined);assert.equal(turn.params.sandboxPolicy,undefined);
 }finally{before.close();after.close();}
});

for(const mode of ['recovery-wrong-sandbox','recovery-wrong-approval','recovery-config-error','recovery-missing-config','recovery-invalid-servers']){
 test(`reconciliation fails closed on ${mode} without a task turn`,async()=>{
  const f=fixture(mode);let sessions=0;
  try{
   await assert.rejects(runConversation(task(f),'conversation','Reconcile state',{recovery:true,
    config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:2000},onSession:()=>{sessions++;}}));
   assert.equal(sessions,0);assert.equal(f.read().filter(x=>x.method==='turn/start').length,0);
  }finally{f.close();}
 });
}

test('reconciliation can query external state without granting native approval requests',async()=>{
 const f=fixture('recovery-interactions');let approvals=0;
 try{
  await runConversation(task(f),'conversation','Read remote state',{recovery:true,
   config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:2000},onApproval:()=>{approvals++;return {decision:'accept'};}});
  assert.equal(approvals,0);assert.equal(f.read().find(x=>x.approvalResponse?.id===99).approvalResponse.result.decision,'decline');
  assert.deepEqual(f.read().find(x=>x.method==='turn/start').params.sandboxPolicy,{type:'readOnly',networkAccess:true});
 }finally{f.close();}
});

test('reconciliation accepts an already network-enabled read-only thread without widening filesystem access',async()=>{
 const f=fixture('recovery-network-enabled');
 try{
  const r=await runConversation(task(f),'conversation','Read external state',{recovery:true,
   config:{codexBin:f.bin,executionMode:'owner-autonomy',timeoutMs:2000}});
  assert.equal(r.completed,true);assert.equal(f.read().find(x=>x.method==='thread/resume').params.sandbox,'read-only');
 }finally{f.close();}
});
