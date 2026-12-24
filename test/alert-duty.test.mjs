import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,chmodSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AlertDuty,readAlertPolicy} from '../lib/alert-duty.mjs';
import {diagnose} from '../lib/alert-diagnosis.mjs';
import {Store} from '../lib/store.mjs';
import {Feishu} from '../lib/feishu.mjs';
import {GroupRouter} from '../lib/group-router.mjs';

const config={appId:'cli_local',botId:'ou_local',owner:'ou_owner',chatId:'oc_target',
  chatIds:['oc_target','oc_other'],project:'/tmp',runtime:'codex'};
const sender={id:'cli_monitor',open_bot_id:'ou_monitor',sender_type:'app',id_type:'app_id'};
const policy={since:Date.now()-10000,sources:[{appId:sender.id,botId:sender.open_bot_id}],origin:'https://prod.example.org'};
const uuid='550e8400-e29b-41d4-a716-446655440000';
const row=(rule,id=uuid)=>rule+' · 12-01 10:00 北京时间\n'+policy.origin+'/admin/monitoring?tab=alerts&alert_id='+id;
const notification=(stage='严重告警',body=row('模型调用异常'))=>'IKIGEN · 生产 · 应用监控 · '+stage+'\n'+body;
function raw(n,text=notification(),extra={}){
  return {message_id:'om_'+n,chat_id:config.chatId,sender,create_time:String(policy.since+5000+n),
    msg_type:'text',body:{content:JSON.stringify({text})},...extra};
}
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'duty-')),file=join(root,'alert-duty.json');
  const data={appId:config.appId,owner:config.owner,groups:{[config.chatId]:policy}};
  writeFileSync(file,JSON.stringify(data),{mode:0o600});
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const items=new Map(),sent=[];
  const transport=Object.assign(Object.create(Feishu.prototype),{
    config:{...config,chatType:'group'},getMessage:async id=>items.get(id),
    ownerMember:async()=>true,bots:async()=>[],announcement:async()=>({text:'',revision:'1'}),
    replay:async()=>({items:[...items.values()].map(m=>({...m,sender:{...sender,open_bot_id:undefined}})),complete:true}),
    client:{im:{message:{reply:async request=>{sent.push(request);return {code:0,data:{message_id:'om_sent'+sent.length}};}}}},
  });
  const event=m=>{items.set(m.message_id,m);return transport.fromHistory(m);};
  return {root,file,data,transport,event,sent};
}
function fixture(t){
  const f=setup(t),s=new Store(':memory:');
  t.after(()=>s.close());
  const duty=new AlertDuty(s,f.transport,config,policy,async()=>[]);
  return {...f,s,duty,receive:m=>duty.receive(f.event(m)),out:()=>s.all('SELECT * FROM outbox ORDER BY rowid')};
}

test('private configuration binds the receiver, owner, group and source; expansion is opt-in',t=>{
  const {root,file,data}=setup(t);
  assert.deepEqual(readAlertPolicy(root,config),policy);
  for(const diff of [{appId:'cli_x'},{owner:'ou_x'},{chatType:'p2p'},{chatId:'oc_other'}])
    assert.equal(readAlertPolicy(root,{...config,...diff}),null);
  data.groups.oc_other=policy;
  writeFileSync(file,JSON.stringify(data));
  assert.deepEqual(readAlertPolicy(root,{...config,chatId:'oc_other'}),policy);
  chmodSync(file,0o644);
  assert.equal(readAlertPolicy(root,config),null);
});

test('unmentioned live and replay events enter only the duty queue and send one threaded card',async t=>{
  const {root,transport,event,sent}=setup(t);
  const router=new GroupRouter({config,root,transport:{forGroup:()=>transport},runner:()=>assert.fail('executor forbidden')});
  t.after(()=>router.stop());
  await router.startGroup(config.chatId);
  const {service,store,pending}=router.groups.get(config.chatId);
  let probes=0;
  service.alertDuty.inspect=async()=>{probes++;return [{label:'应用就绪',value:'当前未通过'}];};
  const first=event(raw(1));
  await service.reconcile();
  assert.equal(store.one("SELECT value FROM meta WHERE key='sync:error'"),undefined);
  assert.equal(service.alertDuty.pending(),true);
  await router.route({...first,source:'platform-event'});
  router.dispatch();await Promise.all([...pending.values()]);
  await service.flush();
  assert.equal(probes,1);
  assert.equal(sent.length,1);assert.equal(sent[0].path.message_id,'om_1');
  assert.equal(sent[0].data.reply_in_thread,true);
  assert.equal(sent[0].data.msg_type,'interactive');
  assert.match(sent[0].data.content,/ou_owner/);
  assert.doesNotMatch(sent[0].data.content,/550e8400|https:|cli_monitor/);
  assert.equal(store.one('SELECT COUNT(*) n FROM tasks').n,0);
  assert.equal(store.one('SELECT COUNT(*) n FROM jobs').n,0);
  assert.equal(store.one('SELECT body FROM messages').body,'');
});

test('ignore other identities, drills, deleted records and pre-activation replay',async t=>{
  const {event,duty,receive}=fixture(t);
  const first=event(raw(1));
  for(const diff of [{app:'cli_other'},{chat:'oc_other'},{senderType:'user'},{sender:'ou_local'},{chatType:'p2p'}])
    assert.equal(duty.matches({...first,...diff}),false);
  await receive(raw(2,undefined,{sender:{...sender,id:'cli_fake'}}));
  await receive(raw(3,undefined,{sender:{...sender,open_bot_id:'ou_fake'}}));
  await receive(raw(4,undefined,{deleted:true}));
  await receive(raw(5,undefined,{create_time:String(policy.since-1)}));
  await receive(raw(6,'演练'+notification()));
  await receive(raw(7,'@所有人 请帮忙修复'));
  assert.equal(duty.pending(),false);
});

test('batch reminders, escalation and recovery reuse original root, deduplicate and never send a DM',async t=>{
  const {receive,duty,out,transport}=fixture(t);
  transport.ownerMember=async()=>false;
  const body=[row('关闭期间注册成功'),row('注册量异常',uuid.slice(0,-1)+'1')].join('\n');
  await receive(raw(1,notification('预警汇总',body),{root_id:'om_original'}));
  await duty.process();
  await receive(raw(2,notification('预警 30 分钟未认领',body)));
  await duty.process();assert.equal(out().length,1);
  assert.match(out()[0].body,/2 项/);assert.equal(out()[0].owner_report,0);
  duty.store.run("UPDATE outbox SET state='sent' WHERE state='pending'");
  await receive(raw(3,notification('严重告警',row('关闭期间注册成功'))));await duty.process();
  await receive(raw(4,notification('严重告警 5 分钟未认领',row('关闭期间注册成功'))));await duty.process();
  await receive(raw(5,notification('告警恢复',body)));await duty.process();
  await receive(raw(6));await duty.process();
  assert.equal(out().length,3);
  assert.match(out()[2].body,/恢复/);
  assert.ok(out().every(o=>o.root==='om_original'&&o.chat===config.chatId&&o.receive_id_type==='chat_id'));
  assert.equal(duty.canSend(out()[1]),false);
  assert.equal(duty.canSend(out()[2]),true);
});

test('recovery during investigation supersedes stale work; restart resumes only pending reads',async t=>{
  const {s,duty,transport,receive,out}=fixture(t);
  await receive(raw(1));
  duty.inspect=async()=>{await receive(raw(2,notification('告警恢复')));return [];};
  await duty.process();
  assert.equal(out().length,0);
  const restarted=new AlertDuty(s,transport,config,policy,async()=>assert.fail('no recovery probes'));
  await restarted.process();await restarted.process();
  assert.equal(out().length,1);assert.match(out()[0].body,/恢复/);
  assert.equal(out()[0].root,'om_1');assert.equal(out()[0].owner_report,0);
  assert.equal(new AlertDuty(s,transport,config,{...policy,since:policy.since+1}).canSend(out()[0]),false);
});

test('unknown recovery is silent, shutdown aborts, errors remain private and no fix is inferred',async t=>{
  const {s,duty,transport,receive,out}=fixture(t);
  await receive(raw(1,notification('告警恢复')));await receive(raw(2));
  assert.equal(duty.pending(),false);
  await receive(raw(3,notification('严重告警',row('退款通道异常',uuid.slice(0,-1)+'2'))));
  duty.inspect=async()=>{duty.stop();return [];};await duty.process();assert.equal(out().length,0);
  const next=new AlertDuty(s,transport,config,policy,async()=>{throw Error('sensitive detail');});
  await next.process();
  assert.equal(out()[0].owner_report,0);assert.match(out()[0].body,/重复退款/);
  assert.doesNotMatch(out()[0].body,/sensitive|https:/);
});

test('severe cloud resource pressure requires confirmation, single peak does not',()=>{
  const batch=[{severity:'critical',kind:'cloud',rule:'云监控 CPU 使用率'}];
  const metric=value=>[{label:'ECS 通知前 5 分钟采样峰值',value}];
  assert.equal(diagnose(batch,metric('CPU 99.0%（1 点）')).needsFix,false);
  assert.equal(diagnose(batch,metric('CPU 99.0%（3 点，其中 2 点达到 90%）')).needsFix,true);
});

test('a partial recovery before flush replaces the pending batch and preserves the other incident',async t=>{
  const {duty,receive,out}=fixture(t);
  const body=[row('注册量异常'),row('排队等待过久',uuid.slice(0,-1)+'2')].join('\n');
  await receive(raw(1,notification('预警汇总',body)));
  await duty.process();
  await receive(raw(2,notification('告警恢复',row('注册量异常'))));
  await duty.process();await duty.process();
  assert.equal(out()[0].state,'cancelled');
  const pending=out().filter(o=>duty.canSend(o));
  assert.equal(pending.length,2);
  assert.match(pending[0].body,/排队等待过久/);
  assert.doesNotMatch(pending[0].body,/注册量异常/);
  assert.match(pending[1].body,/恢复通知/);
  assert.ok(pending.every(o=>o.root==='om_1'&&o.owner_report===0));
});

test('concurrent delivery and severity changes mention the installer only once',async t=>{
  const {duty,receive,out,s}=fixture(t);
  const initial=raw(1,notification('预警汇总',row('关闭期间注册成功')));
  await Promise.all([receive(initial),receive(initial)]);
  await Promise.all([duty.process(),duty.process()]);
  assert.equal(out().length,1);assert.equal(out()[0].owner_report,1);
  s.run("UPDATE outbox SET state='sent'");
  await receive(raw(2,notification('严重告警',row('关闭期间注册成功'))));
  await duty.process();
  assert.equal(out().length,2);assert.equal(out()[1].owner_report,0);
});

test('only matching recent logs and verified code support a specific diagnosis',()=>{
  const batch=[{severity:'critical',kind:'app',rule:'执行失败率异常'}];
  const current={label:'生产日志 · 通知前 5 分钟',value:'数据库连接等待 8，任务租约过期 2'};
  const previous={...current,label:'生产日志 · 再前 5 分钟'};
  const code=[{label:'代码证据',value:'TraceAcquireEnd 第 100 行'},{label:'代码证据',value:'failExpired 第 40 行'}];
  const match=diagnose(batch,[current,...code]);
  assert.match(match.body,/缩短事务/);
  assert.match(match.body,/租约过期/);
  assert.equal(match.needsFix,false);
  for(const facts of [[previous,...code],[current]])assert.doesNotMatch(diagnose(batch,facts).body,/缩短事务/);
});

test('role-specific code checks cover the entire unsuperseded batch',async t=>{
  const {duty,receive}=fixture(t);
  let rules;
  duty.inspect=async(_a,_p,_s,batch)=>{rules=batch.map(a=>a.rule);return [];};
  await receive(raw(1,notification('预警汇总',row('排队等待过久')+'\n'+row('注册量异常',uuid.slice(0,-1)+'7'))));
  await duty.process();
  assert.deepEqual(rules,['排队等待过久','注册量异常']);
});

const assessment={cause:'疑似重试放大',evidence:'存在上游限流',advice:'调整并发',verification:'复查限流率',needsFix:true};
test('Baymax leads with the decision, keeps the confirmation and reserves a smile for recovery',async t=>{
  const {duty,receive,out,s}=fixture(t);
  duty.config={...config,replyTone:'baymax'};
  duty.policy={...policy,analysis:{enabled:true}};
  duty.analyze=async()=>({...assessment,checks:[]});
  await receive(raw(1));await duty.process();
  const [request]=out();
  assert.match(request.body,/^有一步需要你来决定。.*没有执行修复。/);
  assert.match(request.body,/调整并发/);assert.match(request.body,/@我/);
  assert.doesNotMatch(request.body,/●/);
  assert.equal(request.owner_report,1);
  assert.equal(s.one('SELECT COUNT(*) n FROM jobs').n,0);
  await receive(raw(2,notification('告警恢复')));await duty.process();
  assert.match(out().at(-1).body,/\( ●ᵕ●\)$/);
  assert.equal(out().at(-1).owner_report,0);
});

test('model recommendations go only to the alert topic and never authorize repairs',async t=>{
  const {duty,receive,out,s}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  let calls=0;
  duty.analyze=async()=>{calls++;return assessment;};
  await receive(raw(1));await duty.process();
  await receive(raw(2,notification('严重告警 5 分钟未认领')));await duty.process();
  assert.equal(calls,1);assert.equal(out().length,1);
  assert.match(out()[0].body,/调整并发/);assert.match(out()[0].body,/确认/);
  assert.equal(out()[0].root,'om_1');assert.equal(out()[0].owner_report,1);
  assert.equal(s.one('SELECT COUNT(*) n FROM jobs').n,0);
});
test('a recovery during model inference drops the obsolete assessment and never mentions the owner',async t=>{
  const {duty,receive,out}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  duty.analyze=async()=>{await receive(raw(2,notification('告警恢复')));return assessment;};
  await receive(raw(1));await duty.process();await duty.process();
  assert.equal(out().length,1);assert.match(out()[0].body,/恢复通知/);
  assert.doesNotMatch(out()[0].body,/调整并发/);assert.equal(out()[0].owner_report,0);
});
test('model timeout returns the evidence and targeted rules without leaking the failure',async t=>{
  const {duty,receive,out}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  duty.inspect=async()=>[{label:'生产日志 · 通知前 5 分钟',value:'上游 429 14 次'}];
  duty.analyze=async()=>{throw Error('timeout:private');};
  await receive(raw(1));await duty.process();
  assert.equal(out().length,1);assert.match(out()[0].body,/规则排查/);
  assert.match(out()[0].body,/上游 429 14 次/);assert.doesNotMatch(out()[0].body,/private/);
  assert.equal(out()[0].owner_report,0);
});

test('only the final assessment can request a fix after a bounded, deduplicated investigation',async t=>{
  const {duty,receive,out,s}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  const requested=[];
  duty.check=async(a,p,names)=>{
    assert.equal(a.rule,'模型调用异常');
    requested.push(names);
    return [{label:'指标趋势',value:'没有持续压力'}];
  };
  duty.analyze=async(batch,rows)=>rows.length?
    {...assessment,needsFix:false,advice:'暂时无需调整',checks:[]}:
    {...assessment,checks:['metricTrend','metricTrend']};
  await receive(raw(1));await duty.process();
  assert.deepEqual(requested,[['metricTrend']]);
  assert.equal(out().length,1);assert.equal(out()[0].owner_report,0);
  assert.match(out()[0].body,/暂时无需调整/);assert.doesNotMatch(out()[0].body,/调整并发/);
  assert.equal(s.one('SELECT COUNT(*) n FROM jobs').n,0);
});

test('a cloud connection alarm runs all checks and only asks the owner for the repair',async t=>{
  const {duty,receive,out,s}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  let calls=0;
  duty.check=async(a,p,names)=>{
    calls++;assert.deepEqual(names,['alertRules','metricTrend','rdsConnections','poolLimits']);
    return [{label:'触发记录',value:'已匹配目标实例及事件'}];
  };
  duty.analyze=async()=>({...assessment,checks:[]});
  await receive(raw(1,'IKIGEN 云监控 · 严重告警\n规则名称：数据库连接数\n事件编号：example'));
  await duty.process();
  assert.equal(calls,1);assert.equal(out().length,1);assert.equal(out()[0].owner_report,1);
  assert.match(out()[0].body,/触发记录已核实/);assert.match(out()[0].body,/尚未执行/);
  assert.equal(s.one('SELECT COUNT(*) n FROM jobs').n,0);
});

test('a recovery during a follow-up lookup prevents a stale verdict',async t=>{
  const {duty,receive,out}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  let calls=0;
  duty.check=async()=>{await receive(raw(2,notification('告警恢复')));return [];};
  duty.analyze=async()=>{calls++;return {...assessment,checks:['poolLimits']};};
  await receive(raw(1));await duty.process();await duty.process();
  assert.equal(calls,1);assert.equal(out().length,1);assert.match(out()[0].body,/恢复通知/);
  assert.equal(out()[0].owner_report,0);
});

test('a second request for more checks terminates with evidence, not an execution loop',async t=>{
  const {duty,receive,out}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  let calls=0,checks=0;
  duty.check=async()=>{checks++;return [{label:'连接池上限',value:'信息不全'}];};
  duty.analyze=async()=>{calls++;return {...assessment,checks:['poolLimits']};};
  await receive(raw(1));await duty.process();
  assert.equal(calls,2);assert.equal(checks,1);assert.equal(out().length,1);
  assert.match(out()[0].body,/信息不全/);assert.equal(out()[0].owner_report,0);
});

test('simulations stay separate and cannot ask for a production repair',async t=>{
  const {duty,receive,out}=fixture(t);
  duty.policy={...policy,analysis:{enabled:true}};
  duty.check=async()=>[];
  duty.analyze=async()=>({...assessment,checks:[]});
  const content='IKIGEN 云监控 · 预警\n规则名称：CPU 使用率\n事件编号：event-1';
  await receive(raw(1,'【模拟告警】\n'+content));await duty.process();
  await receive(raw(2,content));await duty.process();
  assert.equal(out().length,2);assert.equal(out()[0].owner_report,0);
  assert.match(out()[0].body,/模拟无需修复/);assert.match(out()[1].body,/触发尚未证实/);
});
