import {execFile} from 'node:child_process';
import {isAbsolute,basename} from 'node:path';
import {promisify} from 'node:util';

const run=promisify(execFile);
const minute=60_000;
const common=[['CpuUsage','CPU'],['MemoryUsage','内存'],['ConnectionUsage','连接']];
const sources=[
  ['ecs','ECS','acs_ecs_dashboard',/^i-[a-z0-9]+$/,[['CPUUtilization','CPU'],['memory_usedutilization','内存']]],
  ['rds','RDS','acs_rds_dashboard',/^pgm-[a-z0-9]+$/,common],
  ['redis','Redis','acs_kvstore',/^r-[a-z0-9]+$/,common],
];

// All arguments except the bounded time window come from local configuration
// and fixed metric definitions. Never forward alert text, IDs, links or errors.
async function peak(config,instanceId,namespace,metric,end,signal,execute,trend=false){
  const start=end-(trend?10:5)*minute;
  const args=['cms','DescribeMetricList','--region',config.region,
    '--Namespace',namespace,'--MetricName',metric,'--Period','60',
    '--StartTime',String(start),'--EndTime',String(end),'--Length',trend?'20':'10',
    '--Dimensions',JSON.stringify([{instanceId}])];
  try{
    signal?.throwIfAborted();
    const {stdout}=await execute(config.cli,args,{signal,timeout:5000,maxBuffer:65536,encoding:'utf8'});
    const result=JSON.parse(stdout);
    if(result.Success!==true||String(result.Code)!=='200'||result.NextToken)return '查询失败';
    const rows=typeof result.Datapoints==='string'?JSON.parse(result.Datapoints):result.Datapoints;
    if(!Array.isArray(rows)||rows.length>(trend?20:10))return '响应异常';
    const values=rows.filter(p=>p?.instanceId===instanceId&&Number.isSafeInteger(p.timestamp)
      &&p.timestamp>=start&&p.timestamp<end&&Number.isFinite(p.Maximum)&&p.Maximum>=0&&p.Maximum<=100);
    if(!values.length)return '无有效样本';
    if(trend){
      const show=points=>points.length?Math.max(...points.map(p=>p.Maximum)).toFixed(1)+'%（'+new Set(points.map(p=>p.timestamp)).size+' 点）':'缺样';
      const cutoff=end-5*minute;
      return show(values.filter(p=>p.timestamp<cutoff))+' → '+show(values.filter(p=>p.timestamp>=cutoff));
    }
    const highest=Math.max(...values.map(p=>p.Maximum));
    const samples=new Set(values.map(p=>p.timestamp)).size;
    const high=new Set(values.filter(p=>p.Maximum>=90).map(p=>p.timestamp)).size;
    return highest.toFixed(1)+'%（'+samples+' 点'+(high>=2?'，其中 '+high+' 点达到 90%':'')+'）';
  }catch{
    signal?.throwIfAborted();
    return '查询失败';
  }
}

export async function collectTrend(alert,cloud,{signal,execute=run}={}){
  const end=alert?.created;
  if(!Number.isSafeInteger(end)||end<10*minute||end>Date.now()+minute||
    typeof cloud?.cli!=='string'||!isAbsolute(cloud.cli)||basename(cloud.cli)!=='aliyun'||
    !/^[a-z][a-z0-9-]{2,40}$/.test(cloud.region||''))return [{label:'指标趋势',value:'查询入口或时间窗无法核验'}];
  const axis=({'云监控 CPU 使用率':'CPU','云监控 内存使用率':'内存',
    '云监控 Redis 内存使用率':'内存'})[alert.rule];
  const target=alert.rule==='云监控 数据库连接数'?'rds':alert.rule==='云监控 Redis 内存使用率'?'redis':null;
  const selected=sources.filter(([key])=>(!target||key===target)&&!(alert.rule==='云监控 磁盘使用率'&&key==='redis'));
  return Promise.all(selected.map(async([key,name,namespace,pattern,metrics])=>{
    if(!pattern.test(cloud[key]||''))return {label:'指标趋势',value:name+' 未配置目标实例'};
    const values=[];
    const selectedMetrics=alert.rule==='云监控 磁盘使用率'
      ?({ecs:[['diskusage_utilization','磁盘']],rds:[['DiskUsage','磁盘']]}[key]||[]):metrics;
    for(const [metric,label] of selectedMetrics){
      if(axis&&axis!==label)continue;
      values.push(label+' '+await peak(cloud,cloud[key],namespace,metric,end,signal,execute,true));
    }
    return {label:'指标趋势',value:name+' 使用率，通知前 10 至 5 分钟 → 通知前 5 分钟，60 秒采样峰值：'+values.join('，')};
  }));
}

export async function collectEvidence(alert,config,{signal,execute=run}={}){
  signal?.throwIfAborted();
  const end=alert?.created;
  if(!Number.isSafeInteger(end)||end<5*minute||end>Date.now()+minute)
    return [{label:'云监控',value:'通知时间无法核验，未查询指标'}];
  if(typeof config?.cli!=='string'||!isAbsolute(config.cli)||basename(config.cli)!=='aliyun'
    ||!/^[a-z][a-z0-9-]{2,40}$/.test(config.region||''))
    return [{label:'云监控',value:'未配置受信任的查询入口'}];
  // At most three simultaneous reads. A failed metric is never a zero.
  const evidence=await Promise.all(sources.map(async([key,label,namespace,pattern,metrics])=>{
    const instance=config[key];
    if(typeof instance!=='string'||!pattern.test(instance))return {label,value:'未配置目标实例'};
    const parts=[];
    for(const [metric,name] of metrics){
      const result=await peak(config,instance,namespace,metric,end,signal,execute);
      parts.push(name+' '+result);
    }
    return {label:label+' 通知前 5 分钟采样峰值',value:parts.join('，')};
  }));
  signal?.throwIfAborted();
  return evidence;
}
