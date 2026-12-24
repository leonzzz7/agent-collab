import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {basename,isAbsolute} from 'node:path';
import {promisify} from 'node:util';

const run=promisify(execFile);
const targets=[
  ['ecs','ECS','acs_ecs_dashboard',/^i-[a-z0-9]+$/,{
    'CPU 使用率':['CPUUtilization','cpu_total'],'内存使用率':['memory_usedutilization'],'磁盘使用率':['diskusage_utilization']}],
  ['rds','RDS','acs_rds_dashboard',/^pgm-[a-z0-9]+$/,{
    'CPU 使用率':['CpuUsage'],'内存使用率':['MemoryUsage'],'磁盘使用率':['DiskUsage'],
    '数据库连接数':['PG_ConnectionTotal','ConnectionUsage']}],
  ['redis','Redis','acs_kvstore',/^r-[a-z0-9]+$/,{
    'CPU 使用率':['CpuUsage'],'内存使用率':['MemoryUsage','StandardMemoryUsage','ShardingMemoryUsage'],
    'Redis 内存使用率':['MemoryUsage','StandardMemoryUsage','ShardingMemoryUsage']}],
];
// Units checked with DescribeMetricMetaList. A connection count and a
// connection ratio are separate metrics and never share a threshold.
const unit=name=>name==='PG_ConnectionTotal'?'个连接':'%';
const stats=new Map([['Average','平均值'],['AVG','平均值'],['Maximum','最大值'],['MAX','最大值'],
  ['Minimum','最小值'],['MIN','最小值'],['Value','当前值']]);
const operators=new Map([['GreaterThanThreshold','大于'],['GreaterThanOrEqualToThreshold','至少'],
  ['LessThanThreshold','小于'],['LessThanOrEqualToThreshold','至多'],['>','大于'],['>=','至少'],['<','小于'],['<=','至多']]);
function number(value){
  return ['number','string'].includes(typeof value)&&/^\d{1,9}(\.\d{1,8})?$/.test(String(value))?Number(value):null;
}
function threshold(stat,op,value,metric,period){
  const seconds=number(period),limit=number(value);
  if(!stats.has(stat)||!operators.has(op)||limit==null||!Number.isInteger(seconds)||seconds<1||seconds>86400)return null;
  return seconds+' 秒'+stats.get(stat)+operators.get(op)+limit+unit(metric);
}
function unpack(value){
  try{return typeof value==='string'?JSON.parse(value):value;}catch{return null;}
}
function matches(alert,key){
  return alert.id==='cloud-'+createHash('sha256').update(key).digest('hex').slice(0,32);
}
const report=(rule,history)=>[{label:'告警规则',value:rule},{label:'触发记录',value:history}];

function classicRules(result,target){
  const list=result.Alarms?.Alarm;
  if(!Array.isArray(list)||list.length!==result.Total||list.length>50)throw Error();
  return list.filter(r=>r.Namespace===target.ns&&target.metrics.includes(r.MetricName)&&r.EnableState===true)
    .map(r=>{
      const resources=unpack(r.Resources);
      const bound=Array.isArray(resources)&&resources.some(x=>x?.instanceId===target.id);
      if(Array.isArray(resources)&&resources.length&&!bound&&resources.every(x=>x?.instanceId&&x.instanceId!=='*'))return null;
      const terms=[];
      for(const level of ['Critical','Warn','Info']){
        const e=r.Escalations?.[level];
        const term=e&&threshold(e.Statistics,e.ComparisonOperator,e.Threshold,r.MetricName,r.Period);
        if(term&&r.RuleType==='STATIC')terms.push(term+(number(e.Times)?'，连续 '+number(e.Times)+' 次':''));
      }
      return {target,metric:r.MetricName,id:r.RuleId,updated:r.GmtUpdate,bound,terms,origin:'经典'};
    }).filter(Boolean);
}
function modernRules(data,scope,workspace){
  const rules=data.data?.alertRules;
  if(data.success!==true||String(data.code)!=='200'||!Array.isArray(rules)||rules.length!==data.data.totalCount||
    data.nextToken||rules.length>50)throw Error();
  const candidates=[];
  for(const r of rules){
    if(r.enabled!==true||r.workspace!==workspace)continue;
    const q=r.queryConfig,cond=r.conditionConfig;
    const target=scope.find(t=>t.ns===q?.namespace&&t.metrics.includes(q?.metric));
    if(!target)continue;
    const bound=Array.isArray(r.observeResourceList)&&r.observeResourceList.includes(target.id);
    if(!bound&&Array.isArray(r.observeResourceList)&&r.observeResourceList.length&&!r.observeResourceGlobalScope)continue;
    const term=threshold(q.aggregate,cond?.operator,cond?.threshold,q.metric,q.windowSecs);
    candidates.push({target,metric:q.metric,id:r.uuid,updated:r.updatedAt,bound,terms:term?[term]:[],origin:'新版'});
  }
  return candidates;
}
function modernHistory(data,inc,workspace,scope,region,alert){
  const records=data.data??[],incidents=inc.incidentList??[];
  if(!Array.isArray(records)||!Array.isArray(incidents)||records.length!==data.totalCount||
    incidents.length!==inc.total||data.nextToken||inc.nextToken)throw Error();
  const linked=incidents.filter(i=>i.workspace===workspace&&typeof i.incidentId==='string'&&
    matches(alert,region+'/incident/'+i.incidentId)&&inWindow(i.time,alert.created));
  return records.flatMap(h=>{
    if(h.workspace!==workspace||h.regionId!==region||!inWindow(h.startTime,alert.created)||
       !['Alarm','ALARM'].includes(h.status)||typeof h.alertHistoryId!=='string'||!h.alertHistoryId)return [];
    const exact=matches(alert,'event/'+h.alertHistoryId)||linked.some(i=>i.groupingKeys?.['labels.alertHistoryId']===h.alertHistoryId);
    if(!exact)return [];
    const labels=h.labels||{};
    const target=scope.find(t=>t.ns===labels.namespace&&t.metrics.includes(labels.metricName)&&labels.instanceId===t.id);
    if(!target)return [];
    return [{target,metric:labels.metricName,id:h.alertRuleId,origin:'新版',time:h.startTime,
      value:number(h.instanceDetail?.value)}];
  });
}
function inWindow(time,created){
  return /^\d{13}$/.test(String(time))&&Number(time)>=created-900000&&Number(time)<=created;
}
function classicHistory(data,target,alert){
  const list=data.AlertLogList?.Alarm??data.AlertLogList;
  if(!Array.isArray(list)||list.length>=50)throw Error();
  return list.flatMap(h=>{
    if(h.Namespace!==target.ns||h.InstanceId!==target.id||!target.metrics.includes(h.MetricName)
      ||!inWindow(h.AlertTime,alert.created)||h.Level==='OK')return [];
    const message=unpack(h.Message);
    if(![h.LogId,message?.eventId].some(id=>typeof id==='string'&&id&&matches(alert,'event/'+id)))return [];
    const val=number(message?.currentValue);
    return [{target,metric:h.MetricName,id:h.RuleId,origin:'经典',time:Number(h.AlertTime),value:val}];
  });
}

export async function collectRules(alert,cloud,{signal,execute=run}={}){
  if(alert?.kind!=='cloud'||alert.severity==='recovery')return [];
  signal?.throwIfAborted();
  const end=alert.created,region=cloud?.region;
  if(!Number.isSafeInteger(end)||end>Date.now()+60000||end<900000||typeof cloud?.cli!=='string'||
    !isAbsolute(cloud.cli)||basename(cloud.cli)!=='aliyun'||!/^[a-z][a-z0-9-]{2,40}$/.test(region||''))
    return report('查询入口或时间不可核实','未查询，不能确定触发值');
  const scope=targets.flatMap(([key,label,ns,pattern,map])=>{
    const metrics=alert.rule==='云监控告警'?[...new Set(Object.values(map).flat())]:map[alert.rule?.replace(/^云监控 /,'')];
    return Array.isArray(metrics)&&pattern.test(cloud[key]||'')?[{label,ns,metrics,id:cloud[key]}]:[];
  });
  if(!scope.length)return report('未配置对应实例','无可核验目标');
  const start=String(end-900000),stop=String(end);
  const budget=AbortSignal.timeout(16000),bounded=signal?AbortSignal.any([signal,budget]):budget;
  const request=async(...args)=>{
    bounded.throwIfAborted();
    const {stdout}=await execute(cloud.cli,[...args,'--region',region],{signal:bounded,timeout:5000,maxBuffer:262144,encoding:'utf8'});
    const result=JSON.parse(stdout);
    if(args[0]==='cms2'){
      if(result.success!==true||!result.data)throw Error();
      return result.data;
    }
    if(result.Success!==true||String(result.Code)!=='200')throw Error();
    return result;
  };
  // Every request is a fixed read against locally pinned resources. Never
  // pass event IDs, notification links, or expressions from the alert to CLI.
  const ws=request('cms2','workspace','list','-o','json').then(d=>{
    const w=d.workspaces?.[0];
    if(d.total!==1||d.workspaces?.length!==1||w.regionId!==region||!/^[a-zA-Z0-9_-]{1,128}$/.test(w.workspaceName))throw Error();
    return w.workspaceName;
  });
  const modern=async(args)=>request('cms2',...args,'--workspace',await ws,'--max-results','50','-o','json');
  const lookups=await Promise.allSettled([
    Promise.all(scope.map(async t=>classicRules(await request('cms','DescribeMetricRuleList','--Namespace',t.ns,
      '--Page','1','--PageSize','50'),t))).then(groups=>groups.flat()),
    ws.then(async name=>modernRules(await modern(['alert','rule','list']),scope,name)),
    Promise.all(scope.map(async t=>classicHistory(await request('cms','DescribeAlertLogList','--Namespace',t.ns,
      '--PageNumber','1','--PageSize','50','--StartTime',start,'--EndTime',stop,'--EventType','TRIGGERED'),t,alert))).then(groups=>groups.flat()),
    ws.then(async name=>{
      const [history,incidents]=await Promise.all([modern(['alert','history','list','--from',start,'--to',stop]),
        modern(['incident','list','--start-time',start,'--end-time',stop])]);
      return modernHistory(history,incidents,name,scope,region,alert);
    }),
  ]);
  signal?.throwIfAborted();
  const rows=index=>lookups[index].status==='fulfilled'?lookups[index].value:[];
  const rules=[...rows(0),...rows(1)],hits=[...rows(2),...rows(3)];
  const ruleGap=lookups.slice(0,2).some(o=>o.status==='rejected');
  const historyGap=lookups.slice(2).some(o=>o.status==='rejected');
  const hit=!alert.simulated&&!historyGap&&hits.length===1?hits[0]:null;
  const related=hit?rules.filter(r=>r.origin===hit.origin&&r.id&&r.id===hit.id&&r.target===hit.target&&r.metric===hit.metric):rules;
  const candidate=related.length===1?related[0]:null;
  const prefix=alert.rule==='云监控 数据库连接数'?'目标为配置的 RDS，连接总数按个、连接使用率按百分比。':'';
  let rule=prefix+(ruleGap?'部分规则查询失败或结果不完整。':'已查经典与新版云监控。');
  if(!related.length)rule+='未找到可核验的同指标规则，阈值和周期未知';
  else if(!candidate)rule+='有 '+related.length+' 条候选，不能唯一归属';
  else if(!candidate.bound)rule+='候选未明确绑定目标实例，不能确认阈值';
  else{
    const verified=hit&&/^\d{13}$/.test(String(candidate.updated))&&Number(candidate.updated)<=Number(hit.time);
    rule+=(verified?'已关联规则':'当前候选规则，未证实为触发时配置')+'，'+candidate.target.label+' '+candidate.metric+'，'+
      (candidate.terms.join('；')||'阈值或周期未知');
  }
  const history=alert.simulated?'模拟通知不关联真实触发值'+(historyGap?'，部分历史未能核实':'，已查通知前 15 分钟的两套告警历史'):
    historyGap?'历史查询失败或不完整，无法确认触发值':hits.length>1?'多个历史记录匹配，无法唯一确认触发值':
    !hit?'通知前 15 分钟无对应实例、指标和事件编号同时匹配的记录，触发值未知':
    '已匹配'+hit.origin+'云监控历史，'+hit.target.label+' '+hit.metric+'，'+
      (hit.value==null?'事件未提供可核验的触发值':'触发值 '+hit.value+unit(hit.metric));
  return report(rule,history);
}
