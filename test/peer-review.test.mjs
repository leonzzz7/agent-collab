import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
import {createProjectReviewTools} from '../lib/project-review-tools.mjs';
import {resolvePeerReview} from '../lib/peer-review.mjs';

const repo='example/project',url='https://github.com/'+repo+'/pull/17',other=url.replace('/17','/18');
const base='a'.repeat(40),head='b'.repeat(40);
const c={appId:'cli_test',chatId:'oc_group',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:tmpdir()};
const request='请开展 Draft PR #17 第二轮核验。\n仓库 Example/Project\nPR '+url+
  '\n基线 origin/develop@'+base+'\n本轮固定待审 '+head+'\n参考旧 PR #18。';
function open(){
  return createProjectReviewTools({project:c.project,execute:async(cmd,args)=>{
    if(cmd==='git')return 'git@github.com:Example/Project.git';
    assert.equal(args.at(-1),'repos/Example/Project/pulls/17');
    return JSON.stringify({number:17,draft:true,state:'open',title:'demo',base:{sha:base,repo:{full_name:repo}},head:{sha:head,repo:{full_name:repo}}});
  }});
}
function fixture(t){
  const s=new Store(':memory:'),sent=[],runs=[];
  const service=new Service(s,{
    async send(out){sent.push(out);return 'om_out_'+sent.length;},
    async topicContext(){return {available:true,items:[{id:'om_keep',text:'PR17 同一对象'},{id:'om_wrong',text:'PR18 其他对象'}]};}
  },c,async(task,kind,prompt,options)=>{
    runs.push({ctx:JSON.parse(prompt.slice(prompt.lastIndexOf('\n{')+1)),options});
    return {session:'ephemeral',text:JSON.stringify({reply:'检查完成',next:null,progress:null,ownerReport:null,collaborationResults:null})};
  });
  service.openReviewTools=open;
  t.after(async()=>{service.disable();await service.reactions.stop();s.close();});
  return {service,s,sent,runs};
}
function message(text,type='app',wire=false){
  const envelope={exchange:'incoming',message:'request',inReplyTo:null,to:c.botId,kind:'request',expectsReply:true,turn:1,deadline:Date.now()+60000};
  return {app:c.appId,chat:c.chatId,chatType:'group',id:'om_input',root:'om_root',sender:'ou_peer',senderType:type,mentioned:true,
    text:text+(wire?'\n[agent-collab:v1]'+JSON.stringify(envelope):''),created:Date.now(),source:'platform-event'};
}
for(const [type,wire,text] of [['app',true,request],['user',false,'请检查 PR17'],['app',false,url],['user',true,'查询 PR #17']]){
  test('read-only subject for '+type+' wire='+wire+' does not bind owner or leak another PR',async t=>{
    const {service,s,sent,runs}=fixture(t),e=message(text,type,wire);
    const {task}=service.receive(e);assert.equal(service.receive(e).duplicate,true);
    s.run('UPDATE tasks SET session=? WHERE id=?','original',task);
    await service.tick();await service.flush();
    assert.equal(runs.length,1);const {ctx,options}=runs[0];
    assert.equal(ctx.taskContext.subject,url);assert.equal(ctx.taskContext.handoff,null);
    assert.deepEqual(ctx.topic.items.map(x=>x.id),['om_keep']);
    assert.ok(options.peerReview&&options.referenceOnly);
    assert.equal(s.task(task).session,'original');assert.equal(service.isolation.subject(s.task(task)),null);
    assert.equal(s.one('SELECT * FROM meta WHERE key=?','task-subject:'+task),undefined);
    assert.equal(sent.filter(x=>x.body.includes('检查完成')).length,1);
    if(wire)assert.equal(s.one('SELECT state FROM exchanges').state,'closed');
    if(type==='app'&&!wire)assert.equal(sent[0].reply_to,e.id);
  });
}
for(const type of ['user','app'])test('new '+type+' exchange without keywords cannot resume owner session',async t=>{
  const {service,runs,s}=fixture(t);
  const {task}=service.receive(message('梳理一下目录结构',type,true));
  s.run('UPDATE tasks SET session=? WHERE id=?','original',task);
  await service.tick();
  assert.ok(runs[0].options.peerReview&&runs[0].options.referenceOnly);
  assert.equal(runs[0].ctx.taskContext.subject,'task:'+task);
  assert.equal(service.isolation.subject(s.task(task)),null);
  assert.equal(s.task(task).session,'original');
});
for(const type of ['user','app'])test('an unbound '+type+' cannot relay a new assignment or create a stage',async t=>{
  const {service,s,sent}=fixture(t);
  service.conversationRunner=async(task,kind,prompt,options)=>{
    assert.ok(options.peerReview&&options.referenceOnly);
    return {session:'ephemeral',text:JSON.stringify({reply:'',next:{recipient:'ou_third',body:'forward'},progress:null})};
  };
  const e=message('查一下',type,true);
  delete e.chatType;
  const {task}=service.receive(e);
  await service.tick();await service.flush();
  assert.equal(s.one('SELECT state FROM jobs WHERE task=?',task).state,'failed');
  assert.equal(s.all('SELECT * FROM jobs').length,1);
  assert.equal(s.all('SELECT * FROM exchanges').length,1);
  assert.equal(s.one('SELECT state FROM exchanges').state,'closed');
  assert.equal(sent.filter(x=>x.body.includes('不能发起协作')).length,1);
  assert.equal(s.task(task).session,null);
});
test('mismatched owner target, ambiguous PRs and cross-repo requests ask the requester once',async t=>{
  for(const [text,owner,wire] of [[request,other,true],['请对比 PR17 和 PR18',null,false],[url.replace('example/','other/'),null,true]]){
    const {service,s,runs,sent}=fixture(t),e=message(text,'app',wire);
    const {task}=service.receive(e);
    if(owner)s.run('INSERT INTO meta VALUES(?,?)','task-subject:'+task,JSON.stringify({subject:owner}));
    await service.tick();await service.flush();await service.tick();await service.flush();
    assert.equal(runs.length,0);assert.equal(sent.length,1);
    assert.match(sent[0].body,/请/);assert.equal(service.isolation.subject(s.task(task)),owner);
    if(wire)assert.equal(s.one('SELECT state FROM exchanges').state,'closed');
    else{assert.equal(sent[0].reply_to,e.id);assert.equal(service.obligations.pending(s.task(task)).length,0);}
  }
});
test('fixed versions are checked, scoped and never replaced with the latest PR',async()=>{
  const {subject,createReviewTools}=await resolvePeerReview(message(request),url,open);
  assert.equal(subject,url);
  const tools=createReviewTools();
  assert.equal((await tools.call('project_pr',{number:17})).head,head);
  await assert.rejects(tools.call('project_pr',{number:18}));
  await assert.rejects(tools.call('project_compare',{base,head:base}));
  await assert.rejects(tools.call('project_file',{commit:'c'.repeat(40),path:'src/file.js'}));
  await assert.rejects(tools.call('local_project_file',{path:'file.js'}));
  for(const text of [request.replace(base,head),request.replace(head,base),'PR17 (aaaaaaa → ccccccc)',request.replace('/17','/18'),
    request.replace('Example/Project','other/repo'),'PR #17 https://github.com.evil.example/example/project/pull/17']){
    assert.ok((await resolvePeerReview(message(text),null,open)).reply,text);
  }
  assert.ok((await resolvePeerReview({...message(request),contentPartial:true},null,open)).reply);
  assert.ok((await resolvePeerReview(message(request),null,async()=>{throw Error('offline');})).reply);
});
