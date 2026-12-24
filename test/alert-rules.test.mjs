import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {collectRules} from '../lib/alert-rules.mjs';

const config={region:'cn-example',cli:'/bin/aliyun',rds:'pgm-private',ecs:'i-private',redis:'r-private'};
const hash=s=>'cloud-'+createHash('sha256').update(s).digest('hex').slice(0,32);
const alert={kind:'cloud',severity:'warning',rule:'云监控 数据库连接数',created:Date.now(),
  id:hash('event/private-event'),text:'private-notification'};
const ns='acs_rds_dashboard',metric='PG_ConnectionTotal';
const rule={Namespace:ns,MetricName:metric,RuleId:'rule-private',RuleType:'STATIC',GmtUpdate:alert.created-600000,
  Period:60,EnableState:true,Resources:JSON.stringify([{instanceId:config.rds}]),
  Escalations:{Warn:{ComparisonOperator:'GreaterThanThreshold',Statistics:'Maximum',Times:3,Threshold:'180'}}};
const log={Namespace:ns,MetricName:metric,RuleId:rule.RuleId,AlertTime:String(alert.created-60000),Level:'P4',
  InstanceId:config.rds,LogId:'private-event',Message:JSON.stringify({currentValue:'231',payload:'private'})};

function fake({rules=[rule],logs=[log],v2Rules=[],records=[],incidents=[],partial=false,fail=false}={}){
  const calls=[];
  const execute=async(bin,args,options)=>{
    calls.push({bin,args,options});
    const response=o=>({stdout:JSON.stringify(o)});
    const classic=o=>response({Success:true,Code:'200',...o});
    const modern=o=>response({success:true,data:o});
    switch(args[1]){
      case 'DescribeMetricRuleList':return classic({Alarms:{Alarm:rules},Total:rules.length});
      case 'DescribeAlertLogList':return classic({AlertLogList:logs});
      case 'workspace':
        if(fail)throw Error('private');
        return modern({total:1,workspaces:[{regionId:config.region,workspaceName:'ws'}]});
      case 'alert':return args[2]==='rule'
        ?modern({success:true,code:'200',data:{totalCount:v2Rules.length,alertRules:v2Rules}})
        :modern({totalCount:records.length,data:records,nextToken:partial?'opaque':undefined});
      case 'incident':return modern({incidentList:incidents,total:incidents.length});
      default:throw Error('unknown command');
    }
  };
  return {execute,calls};
}
test('classic rule and trigger require a matching instance, event, metric and window; no untrusted CLI parameters',async()=>{
  const f=fake();
  const [r,h]=await collectRules(alert,config,f);
  assert.equal(f.calls.length,6);
  for(const {bin,args,options} of f.calls){
    assert.equal(bin,config.cli);assert.equal(options.timeout,5000);
    assert.equal(options.shell,undefined);
    assert.doesNotMatch(args.join(' '),/private/);
  }
  assert.ok(f.calls.find(c=>c.args[1]==='DescribeAlertLogList').args.includes(String(alert.created-900000)));
  assert.match(r.value,/已关联规则.*60 秒最大值大于180个连接，连续 3 次/);
  assert.match(h.value,/^已匹配.*231个连接/);
  assert.doesNotMatch(JSON.stringify([r,h]),/private/);
  for(const diff of [{LogId:'other'},{InstanceId:'other'},{Namespace:'other'},{MetricName:'CpuUsage'},
    {AlertTime:alert.created+1},{AlertTime:alert.created-900001},{Level:'OK'}]){
    const [,m]=await collectRules(alert,config,fake({logs:[{...log,...diff}]}));
    assert.doesNotMatch(m.value,/已匹配|231/);
  }
});
test('simulation, duplicate records, incomplete pages and permissions errors cannot produce a confirmed event',async()=>{
  const [,sim]=await collectRules({...alert,simulated:true},config,fake());
  assert.match(sim.value,/模拟通知/);assert.doesNotMatch(sim.value,/已匹配|231/);
  for(const opts of [{logs:[log,log]},{partial:true},{fail:true}]){
    const rows=await collectRules(alert,config,fake(opts));
    assert.doesNotMatch(JSON.stringify(rows),/已匹配|231|private/);
  }
  const [ambiguous]=await collectRules(alert,config,fake({rules:[rule,rule],logs:[]}));
  assert.match(ambiguous.value,/2 条候选/);
  const [none]=await collectRules(alert,config,fake({rules:[{...rule,MetricName:'CpuUsage'}],logs:[]}));
  assert.match(none.value,/未找到/);
});
test('modern incident only joins to the selected workspace history by exact ID and pinned labels',async()=>{
  const incidentId='incident-private',workspace='ws',regionId=config.region;
  const selected={...alert,id:hash(regionId+'/incident/'+incidentId)};
  const h={workspace,regionId,alertHistoryId:'linked',alertRuleId:'id',startTime:alert.created-200,
    status:'ALARM',labels:{namespace:ns,instanceId:config.rds,metricName:'ConnectionUsage'},instanceDetail:{value:91}};
  const v2Rules=[{workspace,enabled:true,uuid:'id',updatedAt:alert.created-3000,observeResourceList:[config.rds],
    queryConfig:{namespace:ns,metric:'ConnectionUsage',aggregate:'AVG',windowSecs:300},
    conditionConfig:{operator:'>=',threshold:85}}];
  const i={workspace,time:alert.created-100,incidentId,groupingKeys:{'labels.alertHistoryId':'linked'}};
  const input={records:[h],incidents:[i],v2Rules,rules:[],logs:[]};
  const [r,m]=await collectRules(selected,config,fake(input));
  assert.match(r.value,/300 秒平均值至少85%/);assert.match(m.value,/^已匹配.*91%/);
  for(const diff of [{workspace:'other'},{time:alert.created+1},{incidentId:'unrelated'},{groupingKeys:{}}]){
    const [,unmatched]=await collectRules(selected,config,fake({...input,incidents:[{...i,...diff}]}));
    assert.doesNotMatch(unmatched.value,/已匹配|91%/);
  }
});
test('non-cloud messages, invalid CLI, cancellation and unknown metrics never start a query',async()=>{
  const f=fake();
  await collectRules({...alert,kind:'app'},config,f);
  await collectRules({...alert,severity:'recovery'},config,f);
  await collectRules({...alert,rule:'other'},config,f);
  await collectRules(alert,{...config,cli:'/bin/sh'},f);
  await assert.rejects(collectRules(alert,config,{...f,signal:AbortSignal.abort()}),{name:'AbortError'});
  assert.equal(f.calls.length,0);
});
