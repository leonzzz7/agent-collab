import test from 'node:test';
import assert from 'node:assert/strict';
import {createExecutionPresentation} from '../lib/execution-presentation.mjs';
const totals={inputTokens:1000,cachedInputTokens:800,outputTokens:100,totalTokens:1100,reasoningOutputTokens:30};
const event=(item,extra={})=>({threadId:'thread',turnId:'turn',item,...extra});
function projection(){let clock=100;return {p:createExecutionPresentation({now:()=>clock}).thread('thread','gpt-6.1-sol').turn('turn'),advance:n=>clock+=n};}

test('only matching live thread and turn can supply steps, usage and model routing',()=>{
  const {p}=projection();
  for(const wrong of [{threadId:'other'},{turnId:'old'},{turnId:undefined}]){
    p.notify('thread/tokenUsage/updated',{threadId:'thread',turnId:'turn',tokenUsage:{total:totals},...wrong});
    p.notify('item/completed',event({id:'wrong',type:'commandExecution',status:'completed'},wrong));
    p.notify('model/rerouted',{threadId:'thread',turnId:'turn',toModel:'wrong',...wrong});
  }
  assert.equal(p.finish('completed').usage,null);assert.deepEqual(p.finish('completed').steps,[]);
  assert.equal(p.finish('completed').model,'gpt-6.1-sol');
  p.notify('model/rerouted',{threadId:'thread',turnId:'turn',toModel:'gpt-6.2-sol',reason:'SENSITIVE'});
  assert.equal(p.finish('completed').model,'gpt-6.2-sol');
});

test('thread cumulative usage replaces snapshots, never sums last increments or duplicate totals',()=>{
  const {p}=projection();
  p.notify('thread/tokenUsage/updated',{threadId:'thread',turnId:'turn',tokenUsage:{total:totals,last:{inputTokens:5}}});
  p.notify('thread/tokenUsage/updated',{threadId:'thread',turnId:'turn',tokenUsage:{total:totals,last:{inputTokens:5}}});
  p.turn('turn');assert.deepEqual(p.finish('completed').usage,totals);assert.equal(p.finish('completed').usageScope,'thread');
  p.turn('next');assert.equal(p.finish('completed').usage,null);assert.equal(p.finish('completed').usageIncomplete,true);
});

test('invalid or missing usage is unavailable and failure marks observed usage incomplete',()=>{
  const {p}=projection();
  p.notify('thread/tokenUsage/updated',{threadId:'thread',turnId:'turn',tokenUsage:{total:{...totals,inputTokens:-1}}});
  assert.equal(p.finish('failed').usage,null);
  p.notify('thread/tokenUsage/updated',{threadId:'thread',turnId:'turn',tokenUsage:{total:totals}});
  assert.deepEqual(p.finish('failed').usage,totals);assert.equal(p.finish('failed').usageIncomplete,true);
});

test('step lifecycle deduplicates with native duration, exit code and conservative completion status',()=>{
  const {p,advance}=projection();
  p.notify('item/started',event({id:'cmd',type:'commandExecution',status:'inProgress'},{startedAtMs:1000}));
  p.notify('item/started',event({id:'cmd',type:'commandExecution',status:'inProgress'},{startedAtMs:2000}));
  p.notify('item/completed',event({id:'cmd',type:'commandExecution',status:'completed',exitCode:1,durationMs:9},{completedAtMs:3000}));
  p.notify('item/completed',event({id:'cmd',type:'commandExecution',status:'completed',exitCode:1,durationMs:9},{completedAtMs:3000}));
  p.notify('item/started',event({id:'unfinished',type:'fileChange',status:'inProgress'}));
  p.notify('item/completed',event({id:'tool',type:'dynamicToolCall',status:'completed',success:false}));
  advance(1000);const out=p.finish('failed');
  assert.equal(out.stepCount,3);assert.deepEqual(out.steps[0],{label:'执行命令',status:'failed',durationMs:9,exitCode:1});
  assert.equal(out.steps[1].status,'unknown');assert.equal(out.steps[2].status,'failed');assert.equal(out.durationMs,1000);
});

test('projection keeps only allowlisted labels and numbers, never raw task content or reasoning',()=>{
  const {p}=projection();
  const secret='SENSITIVE_BODY_AND_PATH';
  for(const type of ['reasoning','agentMessage','plan','userMessage','functionCallOutput'])p.notify('item/completed',event({id:type,type,text:secret,summary:[secret],content:[secret]}));
  for(const [i,type] of ['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','imageView','imageGeneration','collabAgentToolCall','contextCompaction'].entries()){
    p.notify('item/completed',event({id:'id'+i,type,status:'completed',command:secret,cwd:secret,arguments:{secret},aggregatedOutput:secret,changes:[{path:secret,diff:secret}],prompt:secret,tool:secret,server:secret}));
  }
  const out=p.finish('completed');assert.equal(out.stepCount,9);assert.ok(!JSON.stringify(out).includes(secret));
  assert.ok(out.steps.every(x=>Object.keys(x).every(k=>['label','status','durationMs','exitCode'].includes(k))));
});

test('completion-only lifecycle can use native item timestamps without inventing a missing start',()=>{
  const {p}=projection();
  p.notify('item/completed',event({id:'native',type:'fileChange',status:'completed',startedAtMs:1000,completedAtMs:1250}));
  p.notify('item/completed',event({id:'missing',type:'fileChange',status:'completed'}));
  const steps=p.finish('completed').steps;
  assert.equal(steps[0].durationMs,250);assert.equal(Object.hasOwn(steps[1],'durationMs'),false);
});

test('retained lifecycle and visible steps are bounded, with incomplete coverage explicit',()=>{
  const {p}=projection();
  for(let i=0;i<70;i++)p.notify('item/started',event({id:'step-'+i,type:'commandExecution'}));
  p.notify('item/completed',event({id:'step-0',type:'commandExecution',status:'completed',exitCode:0}));
  const out=p.finish('completed');assert.equal(out.stepCount,50);assert.equal(out.steps.length,20);assert.equal(out.stepsOmitted,30);
  assert.equal(out.stepsIncomplete,true);assert.equal(out.steps[0].status,'completed');
});

test('model is absent without executor response and turn duration uses native completion value',()=>{
  const p=createExecutionPresentation({now:()=>99999}).thread('thread').turn('turn');
  p.notify('turn/completed',{threadId:'thread',turn:{id:'turn',durationMs:200}});
  assert.equal(p.finish('completed').model,null);assert.equal(p.finish('completed').durationMs,200);
  p.thread('other','<untrusted model>');assert.equal(p.finish('completed').model,null);assert.equal(p.finish('completed').stepCount,0);
});
