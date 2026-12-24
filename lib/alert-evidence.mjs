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
async function peak(config,instanceId,namespace,metric,end,signal,execute){
  const start=end-5*minute;
  const args=['cms','DescribeMetricList','--region',config.region,
    '--Namespace',namespace,'--MetricName',metric,'--Period','60',
    '--StartTime',String(start),'--EndTime',String(end),'--Length','10',
    '--Dimensions',JSON.stringify([{instanceId}])];
  try{
    signal?.throwIfAborted();
    const {stdout}=await execute(config.cli,args,{signal,timeout:5000,maxBuffer:65536,encoding:'utf8'});
    const result=JSON.parse(stdout);
    if(result.Success!==true||String(result.Code)!=='200'||result.NextToken)return '查询失败';
    const rows=typeof result.Datapoints==='string'?JSON.parse(result.Datapoints):result.Datapoints;
    if(!Array.isArray(rows)||rows.length>10)return '响应异常';
    const values=rows.filter(p=>p?.instanceId===instanceId&&Number.isSafeInteger(p.timestamp)
      &&p.timestamp>=start&&p.timestamp<end&&Number.isFinite(p.Maximum)&&p.Maximum>=0&&p.Maximum<=100);
    if(!values.length)return '无有效样本';
    const highest=Math.max(...values.map(p=>p.Maximum));
    const samples=new Set(values.map(p=>p.timestamp)).size;
    const high=new Set(values.filter(p=>p.Maximum>=90).map(p=>p.timestamp)).size;
    return highest.toFixed(1)+'%（'+samples+' 点'+(high>=2?'，其中 '+high+' 点达到 90%':'')+'）';
  }catch{
    signal?.throwIfAborted();
    return '查询失败';
  }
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
  evidence.push({label:'日志依据',value:'尚未核实生产应用日志库，未使用其他环境的日志。'});
  return evidence;
}
