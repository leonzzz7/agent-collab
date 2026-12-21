import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,appendFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from '../lib/codex-bridge.mjs';

test('readonly reassessment retry starts only after the first executor closes and keeps both turns isolated',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'collab-readonly-retry-bridge-')),log=join(directory,'protocol.jsonl');
  writeFileSync(log,'');
  const record=value=>appendFileSync(log,JSON.stringify(value)+'\n');
  const bins=[0,1].map(attempt=>{
    const bin=join(directory,'fake-codex-'+attempt);
    writeFileSync(bin,`#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const attempt=${attempt},log=${JSON.stringify(log)},threadId='result-thread',turnId='turn-'+attempt;
const record=value=>appendFileSync(log,JSON.stringify({attempt,...value})+'\\n');
const send=value=>console.log(JSON.stringify(value));
record({method:'process-start',pid:process.pid});
process.on('SIGTERM',()=>{record({method:'SIGTERM'});setTimeout(()=>{record({method:'process-exit'});process.exit(0);},50);});
createInterface({input:process.stdin}).on('line',line=>{
  const message=JSON.parse(line);record(message);
  if(!message.method){
    if(message.id===900&&attempt===1){
      send({method:'item/completed',params:{threadId,turnId,item:{id:'final',type:'agentMessage',text:JSON.stringify({reply:'Existing result assessed',next:null,ownerReport:null,collaborationResults:null,progress:null})}}});
      send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
    }
    return;
  }
  if(message.method==='initialize')send({id:message.id,result:{}});
  if(message.method==='config/read')send({id:message.id,result:{config:{mcp_servers:{external:{enabled:true,command:'PRIVATE COMMAND',env:{TOKEN:'PRIVATE TOKEN'}}}}}});
  if(message.method==='thread/resume')send({id:message.id,result:{thread:{id:threadId},model:'fixture',sandbox:{type:'readOnly',networkAccess:false},approvalPolicy:'never'}});
  if(message.method==='turn/start'){
    send({id:message.id,result:{turn:{id:turnId}}});
    send({method:'turn/started',params:{threadId,turn:{id:turnId}}});
    send({id:900,method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'forbidden write'}});
  }
  if(message.method==='turn/interrupt'){
    send({id:message.id,result:{}});
    setTimeout(()=>send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'interrupted'}}}),20);
  }
});
`,{mode:0o755});
    return bin;
  });
  const gone=pid=>{try{process.kill(pid,0);return false;}catch(error){return error.code==='ESRCH';}};
  const task={runtime:'codex',project:directory,session:'result-thread'};
  let approvals=0,firstPid,firstClosed=false;
  try{
    await assert.rejects(runConversation(task,'conversation','Assess existing public result',{
      referenceOnly:true,config:{codexBin:bins[0],executionMode:'owner-autonomy',timeoutMs:1000},
      onApproval:()=>{approvals++;return {decision:'accept'};},
      onExecutor:async executor=>{
        if(executor.state==='running')firstPid=executor.pid;
        else{
          assert.ok(gone(firstPid),'closed callback requires the actual process to have exited');
          await new Promise(resolve=>setTimeout(resolve,40));
          firstClosed=true;record({attempt:0,method:'closed-receipt-persisted'});
        }
      }
    }),error=>{
      assert.equal(error.code,'AGENT_TIMEOUT');assert.equal(error.executorExited,true);
      assert.equal(firstClosed,true);assert.ok(gone(firstPid));return true;
    });
    record({attempt:1,method:'begin-retry'});
    const result=await runConversation(task,'conversation','Assess existing public result',{
      referenceOnly:true,config:{codexBin:bins[1],executionMode:'owner-autonomy',timeoutMs:3000},
      onApproval:()=>{approvals++;return {decision:'accept'};},
      onExecutor:executor=>{if(executor.state==='running'){assert.equal(firstClosed,true);assert.ok(gone(firstPid));}}
    });
    assert.equal(JSON.parse(result.text).reply,'Existing result assessed');assert.equal(approvals,0);
    const events=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
    const position=(attempt,method)=>events.findIndex(item=>item.attempt===attempt&&item.method===method);
    assert.ok(position(0,'process-exit')<position(0,'closed-receipt-persisted'));
    assert.ok(position(0,'closed-receipt-persisted')<position(1,'begin-retry'));
    assert.ok(position(1,'begin-retry')<position(1,'process-start'));
    for(const attempt of [0,1]){
      const thread=events.find(item=>item.attempt===attempt&&item.method==='thread/resume').params;
      const turn=events.find(item=>item.attempt===attempt&&item.method==='turn/start').params;
      assert.equal(thread.threadId,'result-thread');assert.equal(thread.sandbox,'read-only');assert.equal(thread.approvalPolicy,'never');
      assert.deepEqual(thread.environments,[]);assert.deepEqual(thread.config.mcp_servers,{external:{enabled:false}});
      assert.equal(thread.config.web_search,'disabled');assert.equal(thread.dynamicTools,undefined);
      for(const feature of ['shell_tool','unified_exec','code_mode','code_mode_host','js_repl','apps','plugins','multi_agent','multi_agent_v2','browser_use','in_app_browser','computer_use','image_generation','view_image','hooks','memories','goals','skill_search','workspace_dependencies'])
        assert.equal(thread.config.features[feature],false,feature);
      assert.deepEqual(turn.sandboxPolicy,{type:'readOnly',networkAccess:false});assert.equal(turn.approvalPolicy,'never');assert.deepEqual(turn.environments,[]);
      assert.doesNotMatch(JSON.stringify(thread),/PRIVATE COMMAND|PRIVATE TOKEN/);
      assert.deepEqual(events.find(item=>item.attempt===attempt&&item.id===900&&item.result).result,{decision:'decline'});
    }
  }finally{rmSync(directory,{recursive:true,force:true});}
});
