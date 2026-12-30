import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation,conversationOutputSchema} from '../lib/codex-bridge.mjs';

function fixture(t,mode='ok'){
  const dir=mkdtempSync(join(tmpdir(),'reassignment-fork-')),bin=join(dir,'codex'),trace=join(dir,'trace');
  writeFileSync(bin,`#!${process.execPath}
const {appendFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const mode=${JSON.stringify(mode)},trace=${JSON.stringify(trace)},cwd=${JSON.stringify(dir)};
const send=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(trace,JSON.stringify(m)+'\\n');
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='config/read')send({id:m.id,result:{config:{mcp_servers:{remote:{}}}}});
 if(m.method==='thread/fork')send({id:m.id,result:{cwd:mode==='wrong-cwd'?'/':cwd,instructionSources:mode==='instructions'?['/private/rules']:[],
  thread:{id:mode==='same-id'?'original':'fork',forkedFromId:mode==='wrong-source'?'other':'original',cwd,ephemeral:mode!=='persistent',path:mode==='path'?'/tmp/session':null},
  sandbox:{type:mode==='sandbox'?'workspaceWrite':'readOnly',networkAccess:mode==='network'},approvalPolicy:mode==='approval'?'on-request':'never'}});
 if(m.method==='thread/settings/update'){
  send({method:'thread/settings/updated',params:{threadId:mode==='wrong-settings'?'other':'fork',threadSettings:{sandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'never',environments:mode==='environment'?[{cwd:'/'}]:[]}}});
  send({id:m.id,result:{}});
 }
 if(m.method==='thread/read')send({id:m.id,result:{thread:{id:'fork',cwd,ephemeral:true,path:null,environments:mode==='read-environment'?[{cwd:'/'}]:[]}}});
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'turn'}}});
  send({method:'turn/started',params:{threadId:'fork',turn:{id:'turn'}}});
  if(mode==='tool')send({id:100,method:'item/tool/call',params:{threadId:'fork',turnId:'turn',tool:'bad',arguments:{}}});
  else if(mode==='tool-item')send({method:'item/started',params:{threadId:'fork',turnId:'turn',item:{type:'commandExecution'}}});
  else {
   const text=JSON.stringify({reply:'结果',next:null,ownerReport:null,progress:null,collaborationResults:null});
   send({method:'item/completed',params:{threadId:'fork',turnId:'old',item:{type:'agentMessage',text:'old'}}});
   send({method:'item/completed',params:{threadId:'fork',turnId:'turn',item:{type:'agentMessage',text}}});
   send({method:'turn/completed',params:{threadId:'fork',turn:{id:'turn',status:'completed'}}});
  }
 }
});`,{mode:0o755});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {dir,bin,records:()=>existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[]};
}

const prompt=JSON.stringify({consultationResult:{message:'om_result',text:'已完成评审'}});
const options=f=>({config:{codexBin:f.bin,timeoutMs:5000},referenceOnly:true,ephemeralFork:true});

test('reassigned result uses an isolated fork and retains the original session and contract',async t=>{
  const f=fixture(t),finals=[];let saved=0;
  const result=await runConversation({runtime:'codex',project:f.dir,session:'original'},'conversation',prompt,
    {...options(f),onSession:()=>saved++,onFinal:value=>finals.push(value)});
  assert.equal(result.session,'original');assert.equal(JSON.parse(result.text).reply,'结果');
  assert.equal(saved,0);assert.equal(finals.length,1);assert.equal(finals[0].session,'original');
  const records=f.records(),fork=records.find(x=>x.method==='thread/fork').params,turn=records.find(x=>x.method==='turn/start').params;
  assert.equal(records.some(x=>['thread/resume','thread/start'].includes(x.method)),false);
  assert.equal(fork.threadId,'original');assert.equal(fork.ephemeral,true);assert.equal(fork.excludeTurns,true);
  assert.equal(fork.sandbox,'read-only');assert.equal(fork.approvalPolicy,'never');assert.equal(fork.environments,undefined);
  for(const name of ['shell_tool','shell_snapshot','unified_exec','apps','plugins','browser_use','memories'])assert.equal(fork.config.features[name],false,name);
  assert.deepEqual(fork.config.mcp_servers,{remote:{enabled:false}});
  assert.deepEqual(records.find(x=>x.method==='thread/settings/update').params,{threadId:'fork',environments:[],sandboxPolicy:{type:'readOnly',networkAccess:false},approvalPolicy:'never'});
  assert.equal(records.find(x=>x.method==='thread/read').params.threadId,'fork');
  assert.deepEqual(turn.input,[{type:'text',text:prompt}]);assert.deepEqual(turn.outputSchema,conversationOutputSchema);
  assert.deepEqual(turn.sandboxPolicy,{type:'readOnly',networkAccess:false});assert.deepEqual(turn.environments,[]);
});

test('requires a bound conversation and a tool-free, attachment-free read-only mode',async t=>{
  const f=fixture(t),task={runtime:'codex',project:f.dir,session:'original'};
  for(const [input,kind,opts] of [[{...task,session:''},'conversation',options(f)],[task,'conversation',{...options(f),referenceOnly:false}],
    [task,'conversation',{...options(f),peerReview:true}],[task,'conversation',{...options(f),recovery:true}],
    [task,'conversation',{...options(f),imageInputs:[{type:'image',url:'x'}]}],[task,'alert',options(f)]]){
    await assert.rejects(runConversation(input,kind,prompt,opts),/须绑定原任务会话/);
  }
  assert.equal(f.records().length,0);
});

test('fails before sending the result when the fork isolation receipt is unsafe',async t=>{
  for(const mode of ['same-id','wrong-source','persistent','path','wrong-cwd','instructions','sandbox','network','approval','wrong-settings','environment','read-environment']){
    const f=fixture(t,mode);
    await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'original'},'conversation',prompt,options(f)),/未确认原任务只读隔离会话/,mode);
    assert.equal(f.records().some(x=>x.method==='turn/start'),false,mode);
  }
});

test('refuses client requests and tool items in a reassigned result turn',async t=>{
  for(const [mode,error] of [['tool',/拒绝客户端工具请求/],['tool-item',/不接受工具操作/]]){
    const f=fixture(t,mode);
    await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'original'},'conversation',prompt,options(f)),error);
  }
});
