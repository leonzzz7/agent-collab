import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runConversation} from '../lib/codex-bridge.mjs';

function fixture(t,{interrupted=false,riskLevel='high'}={}){
  const dir=mkdtempSync(join(tmpdir(),'review-denial-continuation-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const log=join(dir,'protocol.jsonl'),effects=join(dir,'effects.json'),bin=join(dir,'codex');
  writeFileSync(log,'');writeFileSync(effects,JSON.stringify({rejectedWrites:0,safeWrites:0}));
  writeFileSync(bin,`#!${process.execPath}
import {createInterface} from 'node:readline';
import {appendFileSync,writeFileSync} from 'node:fs';
const log=${JSON.stringify(log)},effects=${JSON.stringify(effects)};
const send=x=>console.log(JSON.stringify(x));
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);appendFileSync(log,JSON.stringify(m)+'\\n');
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(['thread/start','thread/resume'].includes(m.method))send({id:m.id,result:{thread:{id:'session'},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'auto_review'}});
 if(m.method==='turn/start'){
  send({id:m.id,result:{turn:{id:'turn'}}});
  send({method:'turn/started',params:{threadId:'session',turn:{id:'turn'}}});
  send({method:'item/autoApprovalReview/completed',params:{threadId:'unrelated-session',turnId:'other',reviewId:'unrelated-review',review:{status:'denied',riskLevel:'critical'}}});
  send({method:'item/started',params:{threadId:'session',turnId:'turn',item:{id:'private-comment',type:'commandExecution',command:'write-private-comment'}}});
  send({method:'item/autoApprovalReview/completed',params:{threadId:'session',turnId:'turn',reviewId:'private-review',targetItemId:'private-comment',
   startedAtMs:1,completedAtMs:2,decisionSource:'agent',action:{type:'command',command:'write-private-comment',cwd:${JSON.stringify(dir)},source:'shell'},
   review:{status:'denied',riskLevel:${JSON.stringify(riskLevel)},userAuthorization:'medium',rationale:'This comment would expose private implementation details.'}}});
  setTimeout(()=>{
   // The native executor owns the denial: the rejected operation has no effect.
   send({method:'item/completed',params:{threadId:'session',turnId:'turn',item:{id:'private-comment',type:'commandExecution',command:'write-private-comment',status:'declined',aggregatedOutput:'Permission denied. This operation was not executed.'}}});
   if(${JSON.stringify(interrupted)}){
    send({method:'turn/completed',params:{threadId:'session',turn:{id:'turn',status:'interrupted'}}});return;
   }
   // A different comment contains product guidance only and passes the same reviewer.
   send({method:'item/autoApprovalReview/completed',params:{threadId:'session',turnId:'turn',reviewId:'safe-review',targetItemId:'safe-comment',
    startedAtMs:3,completedAtMs:4,decisionSource:'agent',action:{type:'command',command:'write-product-comment',cwd:${JSON.stringify(dir)},source:'shell'},
    review:{status:'approved',riskLevel:'low',userAuthorization:'high',rationale:'Product-level comment within the existing document review authorization.'}}});
   writeFileSync(effects,JSON.stringify({rejectedWrites:0,safeWrites:1}));
   send({method:'item/started',params:{threadId:'session',turnId:'turn',item:{id:'safe-comment',type:'commandExecution',command:'write-product-comment'}}});
   send({method:'item/completed',params:{threadId:'session',turnId:'turn',item:{id:'safe-comment',type:'commandExecution',command:'write-product-comment',status:'completed',exitCode:0}}});
   send({method:'item/completed',params:{threadId:'session',turnId:'turn',item:{id:'answer',type:'agentMessage',text:JSON.stringify({reply:'已提交不含内部细节的普通评论',next:null,ownerReport:null,collaborationResults:null,progress:null})}}});
   send({method:'turn/completed',params:{threadId:'session',turn:{id:'turn',status:'completed'}}});
  },50);
 }
});
`,{mode:0o755});
  return {dir,log,effects,bin};
}

test('native denial stays denied while a different safe action completes under unchanged automatic review',async t=>{
  const f=fixture(t);let approvals=0;const trace=[],reviews=[];
  const result=await runConversation({runtime:'codex',project:f.dir,session:'session'},'conversation','Review the authorized document',{
    config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:3000},
    onApproval:()=>{approvals++;throw Error('Notification must not become a client permission grant');},
    onProgress:value=>trace.push(value),onReview:value=>reviews.push(value)
  });
  assert.equal(result.completed,true);assert.equal(result.session,'session');assert.equal(approvals,0);
  assert.deepEqual(JSON.parse(readFileSync(f.effects,'utf8')),{rejectedWrites:0,safeWrites:1});
  const messages=readFileSync(f.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(messages.filter(x=>x.method==='thread/resume').length,1);
  assert.equal(messages.filter(x=>x.method==='turn/start').length,1);
  assert.equal(messages.filter(x=>x.method==='turn/interrupt').length,0);
  assert.equal(messages.filter(x=>x.method==='thread/start').length,0);
  const thread=messages.find(x=>x.method==='thread/resume').params;
  assert.equal(thread.sandbox,'workspace-write');assert.equal(thread.approvalPolicy,'on-request');assert.equal(thread.approvalsReviewer,'auto_review');
  assert.ok(trace.some(x=>x.steps.some(step=>step.status==='declined')));
  assert.ok(trace.some(x=>x.steps.some(step=>step.status==='completed')));
  assert.equal(reviews.length,1);assert.equal(reviews[0].reviewId,'private-review');assert.equal(reviews[0].review.status,'denied');
  assert.equal(JSON.parse(result.text).reply,'已提交不含内部细节的普通评论');
});

test('critical denial still terminates the bridge before any follow-up action',async t=>{
  const f=fixture(t,{riskLevel:'critical'});
  await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'session'},'conversation','Review the authorized document',{
    config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:3000}
  }),error=>error.approvalReview?.reviewId==='private-review'&&error.approvalReview.review.riskLevel==='critical');
  assert.deepEqual(JSON.parse(readFileSync(f.effects,'utf8')),{rejectedWrites:0,safeWrites:0});
});

test('a native interrupted turn remains a failure and never runs the safe follow-up action',async t=>{
  const f=fixture(t,{interrupted:true});
  await assert.rejects(runConversation({runtime:'codex',project:f.dir,session:'session'},'conversation','Review the authorized document',{
    config:{codexBin:f.bin,executionMode:'reviewed-autonomy',timeoutMs:3000}
  }),/Codex 本轮未成功完成/);
  assert.deepEqual(JSON.parse(readFileSync(f.effects,'utf8')),{rejectedWrites:0,safeWrites:0});
  const messages=readFileSync(f.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(messages.filter(x=>x.method==='turn/start').length,1);
});
