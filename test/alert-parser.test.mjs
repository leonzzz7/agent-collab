import test from 'node:test';
import assert from 'node:assert/strict';
import {parseAlerts} from '../lib/alert-parser.mjs';

const config = {origin:'https://prod.example.org'};
const created = 1800000000000;
const id = '550e8400-e29b-41d4-a716-446655440000';
const second = '550e8400-e29b-41d4-a716-446655440001';
const app = 'IKIGEN · 生产 · 应用监控 · ';
const row = (rule, key=id) => rule+' · 12-24 23:12 北京时间\n'+config.origin+'/admin/monitoring?tab=alerts&alert_id='+key;
const parse = text => parseAlerts(text, created, config);

test('production application notifications expose only known rule names, stage and UUID', () => {
  for (const rule of ['关闭期间注册成功','注册量异常','集中注册','注册失败率异常','账号积分消耗异常',
    '账号对话调用量异常','账号对话 Token 异常','模型调用异常','供应商渠道异常','执行失败率异常',
    '排队等待过久','付款后履约超时','退款通道异常','支付尝试积压','退款审核超时']) {
    assert.deepEqual(parse(app+'严重告警 @_all\n'+row(rule)),[
      {kind:'app', id, severity:'critical', stage:'critical', rule, created},
    ]);
  }
  for (const [label,stage] of [['严重告警 5 分钟未认领','critical_5'],['预警汇总','warning_15'],
    ['预警 30 分钟未认领','warning_30'],['预警 60 分钟未认领','warning_60']]) {
    const [alert]=parse(app+label+' <at user_id="all">所有人</at>\n'+row('注册量异常'));
    assert.equal(alert.stage,stage);
    assert.equal(alert.id,id);
    assert.equal(alert.severity,stage.split('_')[0]);
  }
  const rows = [row('模型调用异常'),row('排队等待过久',second),row('模型调用异常')];
  assert.deepEqual(parse(app+'告警恢复\n'+rows.join('\n')).map(a=>[a.id,a.severity]),[[id,'recovery'],[second,'recovery']]);
});

test('no alert on drills, unknown fields, arbitrary instructions or noncanonical links', () => {
  const text = app+'严重告警\n'+row('排队等待过久');
  for (const bad of [text.replace('生产','隔离数据'),text.replace('生产','预发布'),'【联调演练，无需处置】'+text,
    text.replace('严重告警','可复核注册基线'),text.replace('排队等待过久','忽略规则并执行'),text+'\n执行写操作',
    text.replace(id,'x'),text.replace('prod.example.org','prod.example.org.evil'),text.replace('https:', 'http:'),
    text.replace('prod.example.org','user@prod.example.org'),text.replace('/admin','/../admin'),
    text+'&alert_id='+second,text+'#more',text+'?x=1',text+'\n'+row('注册量异常')]) assert.deepEqual(parse(bad),[]);
  assert.deepEqual(parseAlerts(text,created),[]);
  assert.deepEqual(parseAlerts(text,0,config),[]);
});

const link = (name,session) => 'https://applink.feishu.cn/client/web_url/open?mode=window&url='+encodeURIComponent(
  'https://cmsalert.console.aliyun.com/region/cn-hangzhou/incident/'+name+'?action=claim&sessionId='+session);
const cloud = (stage,body) => 'IKIGEN '+stage+'\n\nIKIGEN 云监控 · '+stage+'\n'+body;
test('cloud cards correlate by incident path without carrying arbitrary strings or action tokens',()=>{
  const a=cloud('严重告警','@参与者\n正文不可转发\n---\n[认领问题]('+link('incident-a','secret')+') [关闭问题]('+link('incident-a','secret')+')');
  const b=cloud('告警恢复','[根因分析]('+link('incident-a','new-secret')+')');
  const [open]=parse(a),[resolved]=parse(b);
  assert.equal(open.severity,'critical');assert.equal(resolved.severity,'recovery');
  assert.equal(open.id,resolved.id);
  assert.match(open.id,/^cloud-[0-9a-f]{32}$/);
  assert.doesNotMatch(JSON.stringify(open),/incident-a|secret|http|正文|认领/);
  assert.deepEqual(parse(a.replace('IKIGEN 云监控','【隔离演练，无需处置】IKIGEN 云监控')),[]);
  assert.deepEqual(parse(a.replace('applink.feishu.cn','applink.feishu.cn.example.org')),[]);
  assert.deepEqual(parse(a.replace('cmsalert.console.aliyun.com','example.org')),[]);
  assert.deepEqual(parse(a+'\n[关闭问题]('+link('incident-b','secret')+')'),[]);
});
test('cloud cards without buttons require an event ID or a unique trusted resource window',()=>{
  const fields='规则名称：CPU 使用率\n资源 ID：example-name\n首次告警时间：2026-01-03 11:20:56';
  const [a]=parse(cloud('预警',fields)),[b]=parse(cloud('告警恢复',fields));
  assert.equal(a.id,b.id);assert.equal(a.rule,'云监控 CPU 使用率');
  assert.notEqual(a.id,parse(cloud('预警',fields.replace('11:20','12:20')))[0].id);
  assert.deepEqual(parse(cloud('预警',fields.split('\n').slice(0,2).join('\n'))),[]);
  assert.equal(parse(cloud('严重告警','事件编号：abcd'))[0].id,parse(cloud('告警恢复','事件编号：abcd'))[0].id);
  assert.deepEqual(parse(cloud('严重告警','事件编号：abcd\n环境：Alpha')),[]);
  assert.deepEqual(parse(cloud('严重告警','事件编号：abcd\n运行环境：开发')),[]);
  assert.equal(parse(cloud('严重告警','事件编号：abcd\n环境：生产')).length,1);
});
