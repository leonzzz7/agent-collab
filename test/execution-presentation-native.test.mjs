import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from '../lib/codex-bridge.mjs';

for(const failed of [false,true])test(`native ${failed?'failed':'completed'} turn carries only current executor telemetry`,async()=>{
  const dir=mkdtempSync(join(tmpdir(),'collab-presentation-native-')),bin=join(dir,'fake-codex');
  writeFileSync(bin,`#!${process.execPath}
const {createInterface}=require('node:readline');
const failed=process.env.TEST_FAIL==='yes';
const send=x=>console.log(JSON.stringify(x)),notify=(method,p)=>send({method,params:p});
const usage=n=>({inputTokens:n,cachedInputTokens:0,outputTokens:5,totalTokens:n+5});
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='thread/resume'){
  notify('turn/started',{threadId:'native-thread',turn:{id:'previous-turn'}});
  notify('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'previous-turn',tokenUsage:{total:usage(999999)}});
  send({id:m.id,result:{thread:{id:'native-thread'},model:'gpt-actual-model'}});
 }
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'current-turn'}}});
  notify('turn/started',{threadId:'native-thread',turn:{id:'current-turn'}});
  notify('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'previous-turn',tokenUsage:{total:usage(999999)}});
  notify('item/started',{threadId:'native-thread',turnId:'current-turn',item:{id:'command',type:'commandExecution',command:'SECRET_COMMAND',cwd:'/PRIVATE_PATH',status:'inProgress'}});
  notify('item/completed',{threadId:'native-thread',turnId:'current-turn',item:{id:'command',type:'commandExecution',command:'SECRET_COMMAND',aggregatedOutput:'PRIVATE_LOG',status:failed?'failed':'completed',exitCode:failed?2:0,durationMs:25}});
  notify('thread/tokenUsage/updated',{threadId:'native-thread',turnId:'current-turn',tokenUsage:{total:usage(300),last:usage(10)}});
  notify('item/completed',{threadId:'native-thread',turnId:'current-turn',item:{type:'agentMessage',text:'{"reply":"done","next":null}'}});
  notify('turn/completed',{threadId:'native-thread',turn:{id:'current-turn',status:failed?'failed':'completed',durationMs:100}});
 }
});`,{mode:0o755});
  try{
    let p;
    const execute=()=>runConversation({runtime:'codex',project:dir,session:'native-thread'},'conversation','test',{config:{codexBin:bin,timeoutMs:5000},env:{TEST_FAIL:failed?'yes':'no'}});
    if(failed)await assert.rejects(execute(),error=>{p=error.presentation;return !!p;});
    else p=(await execute()).presentation;
    assert.equal(p.status,failed?'failed':'completed');assert.equal(p.model,'gpt-actual-model');
    assert.equal(p.durationMs,100);assert.equal(p.stepCount,1);assert.equal(p.steps[0].exitCode,failed?2:0);
    assert.equal(p.steps[0].status,failed?'failed':'completed');assert.equal(p.usage.inputTokens,300);
    assert.equal(p.usageScope,'thread');assert.equal(p.usageIncomplete,failed);
    for(const value of ['SECRET_COMMAND','PRIVATE_LOG','PRIVATE_PATH','999999'])assert.ok(!JSON.stringify(p).includes(value));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
