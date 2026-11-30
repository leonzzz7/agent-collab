import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {CodexBridge,runConversation} from '../lib/codex-bridge.mjs';
import {runAgent} from '../lib/agents.mjs';

const startupBudgetMs=1000;
const rpcReplyDelayMs=4000;

function fixture(t,body){
  const dir=mkdtempSync(join(tmpdir(),'collab-timeout-'));
  const bin=join(dir,'fake-agent'),trace=join(dir,'requests.jsonl');
  writeFileSync(bin,`#!${process.execPath}\n${body}`,{mode:0o755});
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const records=()=>existsSync(trace)?readFileSync(trace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  return {dir,bin,trace,records,env:{TEST_TRACE:trace},task:{runtime:'codex',project:dir,session:'original-thread'}};
}
const rpcServer=`
const {appendFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const record=x=>appendFileSync(process.env.TEST_TRACE,JSON.stringify(x)+'\\n');
record({pid:process.pid});
const send=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(!m.method)return;
 record({method:m.method,threadId:m.params?.threadId});
 const respond=()=>{
  if(m.method==='initialize')send({id:m.id,result:{}});
  if(['thread/start','thread/resume'].includes(m.method))send({id:m.id,result:{thread:{id:'original-thread'}}});
  if(m.method==='turn/start'){
   send({id:m.id,result:{}});
   send({method:'turn/started',params:{threadId:'original-thread',turn:{id:'one-turn'}}});
   const complete=()=>send({method:'turn/completed',params:{threadId:'original-thread',turn:{status:'completed'}}});
   if(process.env.TEST_STALL==='active')setTimeout(complete,${rpcReplyDelayMs});else complete();
  }
  if(m.method==='turn/interrupt')send({id:m.id,result:{}});
 };
 if(m.method===process.env.TEST_STALL)setTimeout(respond,${rpcReplyDelayMs});else respond();
});`;

function assertStopped(records){
  const pids=records.filter(x=>x.pid).map(x=>x.pid);
  assert.equal(pids.length,1,'one child process, without retry');
  assert.throws(()=>process.kill(pids[0],0),{code:'ESRCH'});
}
async function waitForMethod(f,method){
  const deadline=Date.now()+2000;
  while(!f.records().some(x=>x.method===method)){
    assert.ok(Date.now()<deadline,'fake process did not reach '+method);
    await delay(10);
  }
}

for(const phase of ['initialize','thread/start','thread/resume','turn/start','active']){
  test(`conversation deadline during ${phase} stops pending RPCs without a second turn`,async t=>{
    const f=fixture(t,rpcServer),timeoutMs=startupBudgetMs;
    const task={...f.task,session:phase==='thread/start'?null:f.task.session};
    const started=Date.now();let saved;
    await assert.rejects(runConversation(task,'conversation','test',{
      config:{codexBin:f.bin,timeoutMs},env:{...f.env,TEST_STALL:phase},onSession:s=>saved=s,
    }),error=>error.code==='AGENT_TIMEOUT'&&error.timeoutMs===timeoutMs&&/执行超时/.test(error.message));
    if(phase==='active')assert.ok(Date.now()-started<startupBudgetMs+4000+1500,
      'active turn shutdown must stay within its bounded interrupt drain window');
    else assert.ok(Date.now()-started<rpcReplyDelayMs-500,
      'deadline must interrupt RPC initialization, not wait for its delayed response');
    const records=f.records(),methods=records.map(x=>x.method);
    assert.ok(methods.includes(phase==='active'?'turn/start':phase));
    assert.equal(methods.filter(x=>x==='turn/start').length,['turn/start','active'].includes(phase)?1:0);
    assert.equal(saved,['turn/start','active'].includes(phase)?'original-thread':undefined);
    const resumes=records.filter(x=>x.method==='thread/resume');
    assert.ok(resumes.every(x=>x.threadId==='original-thread'));
    assertStopped(records);
  });
}

for(const phase of ['initialize','thread/resume','active']){
  test(`external abort during ${phase} remains cancellation and cannot start another turn`,async t=>{
    const f=fixture(t,rpcServer),controller=new AbortController();
    const result=runConversation(f.task,'conversation','test',{
      config:{codexBin:f.bin,timeoutMs:5000},env:{...f.env,TEST_STALL:phase},signal:controller.signal,
    });
    result.catch(()=>{});
    try{
      await waitForMethod(f,phase==='active'?'turn/start':phase);
      controller.abort(Object.assign(new Error('external cancellation reason'),{code:'AGENT_TIMEOUT'}));
      await assert.rejects(result,error=>error.code==='AGENT_CANCELLED'&&error.timeoutMs===undefined&&/已取消/.test(error.message)&&!/超时/.test(error.message));
      const records=f.records();
      assert.equal(records.filter(x=>x.method==='turn/start').length,phase==='active'?1:0);
      assertStopped(records);
    }finally{controller.abort();await result.catch(()=>{});}
  });
}

test('abort from onSession cannot send turn/start after a successful resume',async t=>{
  const f=fixture(t,rpcServer),controller=new AbortController();
  await assert.rejects(runConversation(f.task,'conversation','test',{
    config:{codexBin:f.bin,timeoutMs:5000},env:f.env,signal:controller.signal,onSession:()=>controller.abort(),
  }),{code:'AGENT_CANCELLED'});
  assert.equal(f.records().filter(x=>x.method==='turn/start').length,0);
  assertStopped(f.records());
});

test('RPC deadline fails the bridge once and rejects subsequent calls without sending them',async t=>{
  const f=fixture(t,rpcServer);
  const bridge=new CodexBridge({config:{codexBin:f.bin},project:f.dir,env:{...f.env,TEST_STALL:'initialize'}});
  let failures=0;bridge.onFailure=()=>failures++;
  try{
    await assert.rejects(bridge.call('initialize',{},startupBudgetMs),error=>error.code==='AGENT_TIMEOUT'&&error.timeoutMs===startupBudgetMs&&error.rpcMethod==='initialize');
    await assert.rejects(bridge.call('thread/start'),error=>error===bridge.error);
    assert.equal(bridge.pending.size,0);
  }finally{await bridge.close();}
  assert.equal(failures,1);
  assert.ok(f.records().some(x=>x.method==='initialize'));
  assert.equal(f.records().filter(x=>x.method==='thread/start').length,0);
  assertStopped(f.records());
});

test('late initialize reply during forced shutdown cannot start a thread or turn',async t=>{
  const f=fixture(t,`
const {appendFileSync}=require('node:fs');
const {createInterface}=require('node:readline');
const record=x=>appendFileSync(process.env.TEST_TRACE,JSON.stringify(x)+'\\n');
const send=x=>console.log(JSON.stringify(x));
process.on('SIGTERM',()=>record({signal:'SIGTERM'}));
record({pid:process.pid});
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(!m.method)return;
 record({method:m.method});
 if(m.method==='initialize')setTimeout(()=>{
  record({reply:'initialize'});send({id:m.id,result:{}});
 },1500);
 if(['thread/start','thread/resume'].includes(m.method))send({id:m.id,result:{thread:{id:'original-thread'}}});
 if(m.method==='turn/start')send({id:m.id,result:{}});
});`),timeoutMs=1000;
  await assert.rejects(runConversation(f.task,'conversation','test',{
    config:{codexBin:f.bin,timeoutMs},env:{...f.env,TEST_STALL:'initialize'},
  }),error=>error.code==='AGENT_TIMEOUT'&&error.timeoutMs===timeoutMs);
  const records=f.records();
  assert.ok(records.some(x=>x.method==='initialize'));
  const terminated=records.findIndex(x=>x.signal==='SIGTERM');
  assert.ok(terminated>=0,'fake process must receive and ignore graceful termination');
  assert.ok(records.findIndex(x=>x.reply==='initialize')>terminated,'initialize reply must arrive after the deadline during shutdown');
  assert.equal(records.filter(x=>['thread/start','thread/resume','turn/start'].includes(x.method)).length,0);
  assertStopped(records);
});

const execServer=`
const {appendFileSync}=require('node:fs');
appendFileSync(process.env.TEST_TRACE,JSON.stringify({pid:process.pid,args:process.argv.slice(2)})+'\\n');
process.stdin.resume();
console.log(JSON.stringify(process.env.TEST_RUNTIME==='claude'?{type:'system',subtype:'init',session_id:'original-thread'}:{type:'thread.started',thread_id:'original-thread'}));
setInterval(()=>{},1000);`;

for(const runtime of ['codex','claude']){
  test(`${runtime} subprocess deadline preserves timeout duration and original session without retry`,async t=>{
    const f=fixture(t,execServer),timeoutMs=startupBudgetMs;let saved;
    await assert.rejects(runAgent({...f.task,runtime},'execute','test',{
      config:{codexBin:f.bin,claudeBin:f.bin,timeoutMs},env:{...f.env,TEST_RUNTIME:runtime},onSession:s=>saved=s,
    }),error=>error.code==='AGENT_TIMEOUT'&&error.timeoutMs===timeoutMs&&/执行超时/.test(error.message));
    assert.equal(saved,undefined,'resuming the same session must not replace its binding');
    const records=f.records();assertStopped(records);
    assert.ok(records[0].args.includes('original-thread'));
  });
  test(`${runtime} subprocess external abort is distinct from its deadline`,async t=>{
    const f=fixture(t,execServer),controller=new AbortController();
    await assert.rejects(runAgent({...f.task,runtime,session:null},'execute','test',{
      config:{codexBin:f.bin,claudeBin:f.bin,timeoutMs:5000},env:{...f.env,TEST_RUNTIME:runtime},
      signal:controller.signal,onSession:()=>controller.abort(new Error('owner cancelled')),
    }),error=>error.code==='AGENT_CANCELLED'&&error.timeoutMs===undefined&&/已取消/.test(error.message)&&!/超时/.test(error.message));
    assertStopped(f.records());
  });
}

test('already-aborted adapters do not spawn a process',async t=>{
  const f=fixture(t,execServer),controller=new AbortController();controller.abort();
  const options={config:{codexBin:f.bin},signal:controller.signal,env:f.env};
  await assert.rejects(runConversation(f.task,'conversation','test',options),{code:'AGENT_CANCELLED'});
  await assert.rejects(runAgent(f.task,'execute','test',options),{code:'AGENT_CANCELLED'});
  assert.deepEqual(f.records(),[]);
});

test('session persistence failure remains its own error rather than timeout or cancellation',async t=>{
  const f=fixture(t,execServer);
  await assert.rejects(runAgent({...f.task,session:null},'execute','test',{
    config:{codexBin:f.bin,timeoutMs:5000},env:f.env,onSession:()=>{throw Error('storage unavailable');},
  }),error=>/持久保存会话/.test(error.message)&&!error.code);
  assertStopped(f.records());
});
