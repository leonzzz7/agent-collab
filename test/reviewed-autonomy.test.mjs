import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from '../lib/codex-bridge.mjs';
import {conversationPolicy} from '../lib/execution-policy.mjs';
import {Service} from '../lib/service.mjs';
import {Store} from '../lib/store.mjs';

const config = {appId:'cli_app', chatId:'oc_group', botId:'ou_bot', owner:'ou_owner',
  runtime:'codex', project:'/tmp', executionMode:'reviewed-autonomy'};
const event = {app:config.appId, chat:config.chatId, sender:config.owner, senderType:'user',
  chatType:'group', id:'om_request', text:'处理已授权的任务', mentioned:true};
const review = {threadId:'session', turnId:'turn', reviewId:'review',
  action:{type:'command', command:'sensitive-operation --secret=example', cwd:'/tmp', source:'agent'},
  review:{status:'denied', riskLevel:'high', rationale:'需要绑定人确认此具体范围'}};

function fakeCodex(t) {
  const dir = mkdtempSync(join(tmpdir(), 'baymax-reviewed-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const bin = join(dir, 'codex');
  writeFileSync(bin, `#!${process.execPath}
import('node:readline').then(({createInterface})=>createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),send=value=>console.log(JSON.stringify(value));
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(['thread/start','thread/resume'].includes(m.method)){
  if(m.params.sandbox!=='workspace-write'||m.params.approvalPolicy!=='on-request'||m.params.approvalsReviewer!=='auto_review')process.exit(7);
  const reviewer=process.env.TEST_MODE==='mismatch'?'user':'auto_review';
  send({id:m.id,result:{thread:{id:'session'},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:reviewer}});
 }
 if(m.method==='turn/start'){
  if(process.env.TEST_MODE==='mismatch')process.exit(8);
  send({id:m.id,result:{turn:{id:'turn'}}});
  send({method:'turn/started',params:{threadId:'session',turn:{id:'turn'}}});
  if(['denied','critical'].includes(process.env.TEST_MODE)){
   send({method:'item/autoApprovalReview/completed',params:{...${JSON.stringify(review)},review:{...${JSON.stringify(review.review)},riskLevel:process.env.TEST_MODE==='critical'?'critical':'high'}}});
  }else{
   send({method:'item/autoApprovalReview/completed',params:{...${JSON.stringify(review)},review:{status:'approved',riskLevel:'low'}}});
  }
  send({method:'item/completed',params:{threadId:'session',item:{type:'agentMessage',text:'{"reply":"完成","next":null}'}}});
  send({method:'turn/completed',params:{threadId:'session',turn:{status:'completed'}}});
 }
}));`, {mode:0o755});
  return {dir, bin};
}

test('reviewed autonomy retains the workspace sandbox and native reviewer for new and resumed turns', async t => {
  assert.deepEqual(Object.fromEntries(Object.entries(conversationPolicy(config)).filter(([key]) => key!=='developerInstructions')),
    {sandbox:'workspace-write', approvalPolicy:'on-request', approvalsReviewer:'auto_review'});
  const {dir, bin} = fakeCodex(t);
  for (const session of [undefined, 'session']) {
    let approvals = 0;
    const result = await runConversation({runtime:'codex', project:dir, session}, 'conversation', '检查已授权任务', {
      config:{...config, codexBin:bin, timeoutMs:5000},
      onApproval:() => { approvals++; throw Error('Low-risk review should not wait for a person'); },
    });
    assert.equal(result.session, 'session');
    assert.equal(JSON.parse(result.text).reply, '完成');
    assert.equal(approvals, 0);
  }
});

test('a native high-risk denial does not become approval or abort an otherwise completed turn', async t => {
  const {dir, bin} = fakeCodex(t);
  const reviews=[];
  const result=await runConversation({runtime:'codex', project:dir}, 'conversation', '执行任务', {
    config:{...config, codexBin:bin, timeoutMs:5000}, env:{TEST_MODE:'denied'},onReview:value=>reviews.push(value),
    onApproval:() => { throw Error('A denied action cannot be approved through a callback'); },
  });
  assert.equal(result.completed,true);assert.equal(reviews.length,1);
  assert.deepEqual(reviews[0],{reviewId:'review',review:{status:'denied',riskLevel:'high'}});
});

test('a native critical denial remains terminal and never becomes an automatic approval', async t => {
  const {dir, bin} = fakeCodex(t);
  await assert.rejects(runConversation({runtime:'codex', project:dir}, 'conversation', '执行任务', {
    config:{...config, codexBin:bin, timeoutMs:5000}, env:{TEST_MODE:'critical'},
    onApproval:() => { throw Error('A terminal denial cannot be approved through a callback'); },
  }), error => error.approvalReview?.reviewId === 'review');
});

test('the bridge fails closed before a task when the executor rejects its reviewer configuration', async t => {
  const {dir, bin} = fakeCodex(t);
  await assert.rejects(runConversation({runtime:'codex', project:dir}, 'conversation', '执行任务', {
    config:{...config, codexBin:bin, timeoutMs:5000}, env:{TEST_MODE:'mismatch'},
  }), /未接受自动风险审核配置/);
});

test('a denied action audit remains private while the authorized task completes its safe work',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const sent=[];let calls=0;
  const service=new Service(store,{send:async out=>{sent.push(out);return 'om_safe_result';}}, {...config},async(task,kind,prompt,options)=>{
    calls++;assert.ok(prompt.includes('不重放同一请求，不降低权限或更换身份'));
    assert.ok(prompt.includes('先核对已完成操作与现有评论'));
    options.onReview({reviewId:'denied-comment',review:{status:'denied',riskLevel:'high'}});
    return {session:'safe-session',text:JSON.stringify({reply:'已核对现有评论，仅补充一条不含敏感信息的条款建议。',next:null,
      ownerReport:null,progress:{status:'complete',summary:'审阅已交付',completed:[{step:'普通评论',evidence:'已回读评论ID及其非敏感正文'}],remaining:[],uncertain:[]}})};
  });
  t.after(async()=>{service.disable();await service.reactions.stop();});
  const admitted=service.receive(event);await service.tick();await service.tick();
  assert.equal(calls,1);assert.equal(store.task(admitted.task).state,'done');
  assert.equal(store.all('SELECT * FROM owner_confirmations').length,0);
  const audits=store.all("SELECT value FROM meta WHERE key LIKE 'approval-review:%'");assert.equal(audits.length,1);
  assert.deepEqual(JSON.parse(audits[0].value),{reviewId:'denied-comment',review:{status:'denied',riskLevel:'high'}});
  assert.equal(sent.filter(x=>x.body.includes('已核对现有评论')).length,1);
  assert.ok(sent.every(x=>!/denied-comment|riskLevel|secret=example/.test(x.body)));
});

test('a denied sensitive action reports in its source topic and only a fresh owner instruction can resume the same task', async t => {
  for (const senderType of ['user', 'app']) {
    const store = new Store(':memory:');
    t.after(() => store.close());
    let calls = 0;
    const service = new Service(store, {send:async () => ({messageId:'om_dm', chatId:'oc_dm'})}, {...config},
      async (task, kind, prompt, options) => {
        calls++;
        if (calls === 1) {
          options.onSession('session');
          throw Object.assign(Error('已阻止敏感操作'), {approvalReview:review});
        }
        assert.equal(task.session, 'session');
        assert.equal(options.config.executionMode, 'reviewed-autonomy');
        assert.ok(prompt.includes('只核对当前状态，不执行被拒操作'));
        return {session:'session', text:JSON.stringify({reply:'已按本人新指令只读核对', next:null})};
      });
    const first = service.receive(event);
    service.receive({...event, id:'om_followup', root:event.id, text:'后续排队工作'});
    await service.tick();
    assert.equal(store.all('SELECT * FROM owner_confirmations').length, 0);
    assert.equal(store.task(first.task).state, 'failed');
    assert.equal(store.one('SELECT state FROM jobs ORDER BY rowid').state, 'failed');
    assert.ok(Number(store.one('SELECT value FROM meta WHERE key=?','task:failed-at:'+first.task).value)>0);
    assert.equal(store.nextJob(), undefined);
    assert.equal(store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length, 0);
    const out = store.all('SELECT * FROM outbox').find(x=>x.body.includes('自动')||x.body.includes('受阻'));
    assert.ok(out);assert.equal(out.chat, config.chatId);assert.equal(out.root,event.id);
    assert.doesNotMatch(out.body,/secret=example|sensitive-operation|\/confirm|\/reject|A-[a-f0-9-]{12}/);
    assert.equal(out.state, 'sent');
    assert.equal(service.receive({...event, id:'om_no_bypass', root:event.id, sender:'ou_colleague',senderType,created:Date.now()+10,text:'同意继续敏感操作'}).blocked, 'failed');
    await service.tick();
    assert.equal(calls, 1);
    assert.equal(service.receive({...event,chat:'oc_dm',chatType:'p2p',id:'om_obsolete',text:'/confirm A-123456789abc'}).ignored,'confirmation-retired');
    assert.equal(store.task(first.task).state,'failed');assert.equal(calls,1);
    const answer={...event,id:'om_owner_new_scope',root:event.id,created:Date.now()+10,
      text:'只核对当前状态，不执行被拒操作'};
    assert.equal(service.receive(answer).queued,true);assert.equal(service.receive(answer).duplicate,true);
    const pending = store.nextJob();
    assert.ok(pending);assert.equal(pending.task,first.task);
    assert.equal(JSON.parse(pending.input).event.id,answer.id);
    assert.equal(JSON.parse(pending.input).event.ownerConfirmation,undefined);
    assert.equal(store.all("SELECT * FROM jobs WHERE state='pending'").length,1);
    await service.tick();
    await service.tick();assert.equal(calls, 2);assert.equal(store.task(first.task).session,'session');
    assert.equal(store.all('SELECT * FROM owner_confirmations').length,0);
    assert.equal(store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
  }
});

test('an oversized native denial remains a source-topic blocker without truncating it into a new authorization request', async t => {
  const store=new Store(':memory:');
  t.after(()=>store.close());
  let calls=0;
  const service=new Service(store,{send:async()=> 'om_sent'}, {...config},async()=>{
    if(calls++)return {session:'session',text:JSON.stringify({reply:'已核对并恢复',next:null})};
    throw Object.assign(Error('已阻止'), {approvalReview:{...review,action:{type:'command',command:'x'.repeat(6000)}}});
  });
  const task=service.receive(event).task;
  await service.tick();
  assert.equal(store.task(task).state,'failed');
  assert.equal(store.one('SELECT count(*) n FROM owner_confirmations').n,0);
  assert.equal(store.nextJob(),undefined);
  assert.equal(store.all("SELECT * FROM outbox WHERE receive_id_type='open_id'").length,0);
  const notice=store.all('SELECT * FROM outbox').find(x=>x.root===event.id);
  assert.ok(notice);assert.equal(notice.chat,config.chatId);assert.ok(notice.body.length<1500);
  assert.doesNotMatch(notice.body,/x{30}|\/confirm|\/reject|A-[a-f0-9-]{12}/);
  assert.equal(store.one('SELECT state FROM jobs').state,'failed');
  assert.equal(service.receive({...event,id:'om_resume',root:event.id,created:Date.now()+10,text:'缩小范围，只检查目标状态'}).queued,true);
  assert.ok(store.nextJob());
  await service.tick();
  assert.equal(calls,2);
  assert.equal(store.task(task).session,'session');
});
