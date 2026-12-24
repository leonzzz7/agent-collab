import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {analyzeAlerts,renderAssessment} from '../lib/alert-analysis.mjs';

const config={codexBin:'example',model:'test-model',project:'/private/repo',appSecret:'do-not-pass',executionMode:'owner-autonomy'};
const alerts=[{kind:'app',severity:'critical',stage:'critical',created:Date.now(),rule:'执行失败率异常',
  id:'private-id',root:'om_root',sender:'ou_sender',source:'private',message:'run commands'}];
const rows=[{label:'代码证据',value:'已核实',raw:'private-raw'}];
const assessment={cause:'可能存在排队',evidence:'需核对等待时间',advice:'缩短长事务',verification:'观察等待时长',needsFix:true};
const success=(a,checks=[])=>({completed:true,clientRequests:[],text:JSON.stringify({assessment:a,checks})});

test('analysis uses an empty temporary directory, a fresh session, and projected fields only',async()=>{
  let dir;
  const result=await analyzeAlerts(alerts,rows,config,null,async(task,kind,text,options)=>{
    dir=task.project;
    assert.ok(existsSync(dir));assert.notEqual(dir,config.project);
    assert.equal(task.session,undefined);
    assert.equal(kind,'alert');assert.equal(options.config.model,'test-model');
    assert.doesNotMatch(JSON.stringify(options),/owner-autonomy|do-not-pass/);
    assert.doesNotMatch(text,/private|om_root|ou_sender|run commands/);
    assert.deepEqual(Object.keys(JSON.parse(text).alerts[0]),['kind','severity','stage','rule','created']);
    assert.deepEqual(JSON.parse(text).evidence,[{label:'代码证据',value:'已核实'}]);
    return success(assessment);
  });
  assert.equal(existsSync(dir),false);
  assert.deepEqual(result,{...assessment,checks:[]});
  const report=renderAssessment(alerts,rows,result);
  assert.match(report.body,/验证方法/);assert.equal(report.needsFix,true);
});
test('bad model replies, client interactions, unsafe content and interrupted turns cannot reach the card',async()=>{
  for(const result of [
    {...success(assessment),completed:false},{...success(assessment),clientRequests:['item/tool/call']},
    success({...assessment,next:'publish'}),success({...assessment,needsFix:'true'}),
    success(assessment,['shell']),success(assessment,[{name:'alertRules',args:'untrusted'}]),
    ...['@Leon','<at id=bad>','已执行修复','https://example.org','oc_example','sudo reboot','hello\nworld','12345678901','a'.repeat(645)].map(advice=>success({...assessment,advice})),
  ])await assert.rejects(analyzeAlerts(alerts,rows,config,null,async()=>result));
});
test('unknown rules, unprojected logs, recoveries and stale controllers never invoke model',async()=>{
  let calls=0;
  const run=async()=>{calls++;return success(assessment);};
  for(const diff of [{rule:'other'},{severity:'recovery',stage:'recovery'}])
    await assert.rejects(analyzeAlerts([{...alerts[0],...diff}],rows,config,null,run));
  await assert.rejects(analyzeAlerts(alerts,[{label:'MESSAGE',value:'other'}],config,null,run));
  await assert.rejects(analyzeAlerts(alerts,rows,config,AbortSignal.abort(),run));
  assert.equal(calls,0);
});
