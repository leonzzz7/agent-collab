import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readdirSync} from 'node:fs';
import {classifyGroupMessage,answerGroupMessage} from '../lib/awareness-model.mjs';

const message=(id,text,extra={})=>({message:id,sender:'P1',senderType:'user',text,created:1000,
  root:null,parent:null,mentions:[],partial:false,...extra});
const event=message('om_current','邮箱还是短信？');
const previous=message('om_question','今天是否收到邮件？',{sender:'Baymax',senderType:'app',mentions:['P1']});
const candidate={key:'C1',kind:'public',sourceMessages:['om_question'],subject:null};
const classify={event,recent:[previous],candidates:[candidate],complete:true};
const answer={event,evidence:[previous],complete:true};
const config={model:'test-model',project:'/untrusted-project',owner:'ou_hidden',session:'original-secret-session'};

test('classification uses an empty isolated project and exposes only the approved projection',async()=>{
  let path;
  const result=await classifyGroupMessage(classify,config,{runner:async(task,kind,prompt,options)=>{
    path=task.project;
    assert.equal(kind,'awareness-classify');assert.equal(task.runtime,'codex');
    assert.equal(task.session,undefined);assert.ok(existsSync(path));assert.deepEqual(readdirSync(path),[]);
    assert.deepEqual(JSON.parse(prompt),classify);
    assert.ok(!prompt.includes('original-secret-session'));assert.ok(!prompt.includes('ou_hidden'));
    assert.deepEqual(Object.keys(options.config).sort(),['codexBin','codexHome','model','timeoutMs']);
    return {completed:true,clientRequests:[],text:JSON.stringify({kind:'followup',candidates:['C1'],evidence:['om_question'],replyNeeded:true})};
  }});
  assert.deepEqual(result,{kind:'followup',candidates:['C1'],evidence:['om_question'],replyNeeded:true});
  assert.equal(existsSync(path),false);
});

test('classification validates candidate, evidence, ambiguity and silent actions',async()=>{
  const run=output=>classifyGroupMessage(classify,config,{runner:async()=>({completed:true,clientRequests:[],text:JSON.stringify(output)})});
  for(const bad of [
    {kind:'followup',candidates:['C2'],evidence:['om_question'],replyNeeded:true},
    {kind:'followup',candidates:['C1'],evidence:['om_current'],replyNeeded:true},
    {kind:'followup',candidates:['C1','C1'],evidence:['om_question'],replyNeeded:true},
    {kind:'followup',candidates:['C1'],evidence:['om_unknown'],replyNeeded:true},
    {kind:'ambiguous',candidates:['C1'],evidence:['om_question'],replyNeeded:true},
    {kind:'context',candidates:[],evidence:[],replyNeeded:true},
    {kind:'new_task',candidates:['C1'],evidence:['om_question'],replyNeeded:true},
    {kind:'ignore',candidates:[],evidence:[],replyNeeded:false,recipient:'ou_other'},
  ])await assert.rejects(run(bad));
  assert.deepEqual(await run({kind:'ignore',candidates:[],evidence:[],replyNeeded:false}),
    {kind:'ignore',candidates:[],evidence:[],replyNeeded:false});
  const recent=[previous,message('om_other','另一个任务')];
  const candidates=[candidate,{key:'C2',kind:'task',sourceMessages:['om_other'],subject:'PR 99'}];
  const ambiguous={kind:'ambiguous',candidates:['C1','C2'],evidence:['om_question','om_other'],replyNeeded:true};
  assert.deepEqual(await classifyGroupMessage({...classify,recent,candidates},config,{runner:async()=>({completed:true,clientRequests:[],text:JSON.stringify(ambiguous)})}),ambiguous);
});

test('rejects unprojected identities, unknown sources, oversized contexts and unexpected input fields',async()=>{
  let calls=0;const options={runner:async()=>{calls++;throw Error('must not run');}};
  for(const bad of [
    {...classify,privateHistory:'secret'},
    {...classify,event:{...event,sender:'ou_real_person'}},
    {...classify,event:{...event,mentions:['ou_bot']}},
    {...classify,event:{...event,privateReply:true}},
    {...classify,event:{...event,text:'x'.repeat(4001)}},
    {...classify,recent:[previous,previous]},
    {...classify,candidates:[{...candidate,sourceMessages:['om_other']}]},
    {...classify,candidates:[candidate,candidate]},
    {...classify,complete:'true'},
  ])await assert.rejects(classifyGroupMessage(bad,config,options));
  assert.equal(calls,0);
});

test('public answer uses only provided evidence and cannot produce a mention',async()=>{
  const result=await answerGroupMessage(answer,config,{runner:async(task,kind,prompt)=>{
    assert.equal(kind,'awareness-answer');assert.deepEqual(JSON.parse(prompt),answer);
    return {completed:true,clientRequests:[],text:JSON.stringify({reply:'是邮件，我还没有看到投递回执。',evidence:['om_question']})};
  }});
  assert.deepEqual(result,{reply:'是邮件，我还没有看到投递回执。',evidence:['om_question']});
  for(const output of [
    {reply:'信息',evidence:['om_unknown']},{reply:'信息',evidence:[]},
    {reply:'',evidence:['om_question']},{reply:'@P1 请看',evidence:['om_question']},
    {reply:'<at user_id="ou_p">人</at>',evidence:['om_question']},
    {reply:'信息',evidence:['om_question','om_question']},
    {reply:'信息',evidence:['om_question'],next:'something'},
  ])await assert.rejects(answerGroupMessage(answer,config,{runner:async()=>({completed:true,clientRequests:[],text:JSON.stringify(output)})}));
  assert.deepEqual(await answerGroupMessage(answer,config,{runner:async()=>({completed:true,clientRequests:[],text:'{"reply":"","evidence":[]}'})}),{reply:'',evidence:[]});
});

test('model failures, cancellation and client interactions never count as a completed result',async()=>{
  let path;
  await assert.rejects(classifyGroupMessage(classify,config,{runner:async task=>{
    path=task.project;return {completed:true,clientRequests:['item/tool/call'],text:'{}'};
  }}),/未正常完成/);
  assert.equal(existsSync(path),false);
  await assert.rejects(classifyGroupMessage(classify,config,{runner:async()=>({completed:false,clientRequests:[],text:'{}'})}),/未正常完成/);
  const signal=AbortSignal.abort();
  await assert.rejects(classifyGroupMessage(classify,config,{signal,runner:async()=>{throw Error('must not run');}}));
});
