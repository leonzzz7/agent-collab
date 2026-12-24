import {execFile} from 'node:child_process';
import {basename,isAbsolute} from 'node:path';
import {promisify} from 'node:util';

const run=promisify(execFile);
const windowMs=300000;
const attributeQuery='Items.DBInstanceAttribute[].{Engine:Engine,DBInstanceId:DBInstanceId,MaxConnections:MaxConnections}';
const unavailable=value=>[{label:'数据库连接',value}];

// All selectors are fixed by the local binding. Only counts, the current
// instance limit and relative sample times leave the adapter.
export async function collectRds(alert,cloud,{signal,execute=run}={}){
  signal?.throwIfAborted();
  const end=alert?.created;
  if(!Number.isSafeInteger(end)||end<2*windowMs||end>Date.now()+60000)
    return unavailable('通知时间无效，未查数据库');
  if(typeof cloud?.cli!=='string'||!isAbsolute(cloud.cli)||basename(cloud.cli)!=='aliyun'
    ||typeof cloud.region!=='string'||!/^[a-z][a-z0-9-]{2,40}$/.test(cloud.region)
    ||typeof cloud.rds!=='string'||!/^pgm-[a-z0-9]+$/.test(cloud.rds))
    return unavailable('未配置可核验的 PostgreSQL 实例');
  const instanceId=cloud.rds;
  async function query(service,action,...args){
    try{
      signal?.throwIfAborted();
      const {stdout}=await execute(cloud.cli,[service,action,'--region',cloud.region,...args],
        {signal,timeout:5000,maxBuffer:65536,encoding:'utf8'});
      return JSON.parse(stdout);
    }catch{
      signal?.throwIfAborted();
      return null;
    }
  }

  const attributes=await query('rds','DescribeDBInstanceAttribute','--DBInstanceId',instanceId,'--cli-query',attributeQuery);
  const item=Array.isArray(attributes)&&attributes.length===1?attributes[0]:null;
  if(item&&(item.DBInstanceId!==instanceId||item.Engine!=='PostgreSQL'))
    return unavailable('实例属性与目标不匹配，停止数据库核对');
  const limit=Number.isSafeInteger(item?.MaxConnections)&&item.MaxConnections>0
    ?item.MaxConnections+' 个':'未能核实';

  async function metric(name,period=60){
    const start=end-2*windowMs,cap=period===5?140:20;
    const data=await query('cms','DescribeMetricList','--Namespace','acs_rds_dashboard',
      '--MetricName',name,'--Period',String(period),'--StartTime',String(start),'--EndTime',String(end),
      '--Length',String(cap),'--Dimensions',JSON.stringify([{instanceId}]));
    if(data?.Success!==true||String(data.Code)!=='200'||data.NextToken)return '查询失败';
    let points=data.Datapoints;
    try{if(typeof points==='string')points=JSON.parse(points);}catch{return '查询失败';}
    if(!Array.isArray(points)||points.length>cap)return '响应不完整';
    const values=new Map();
    for(const p of points){
      if(p?.instanceId!==instanceId||!Number.isSafeInteger(p.timestamp)||p.timestamp<start||p.timestamp>=end||
        !Number.isFinite(p.Maximum)||p.Maximum<0||p.Maximum>1e9)continue;
      values.set(p.timestamp,Math.max(values.get(p.timestamp)??0,p.Maximum));
    }
    if(!values.size)return '无有效样本';
    const earlier=[],later=[];
    for(const [t,v] of values)(t<end-windowMs?earlier:later).push(v);
    const peak=a=>a.length?Math.max(...a)+'（'+a.length+' 点）':'缺样';
    const last=Math.max(...values.keys());
    const freshness=name==='PG_ConnectionTotal'
      ?'，末次 '+values.get(last)+'，距通知 '+Math.ceil((end-last)/1000)+' 秒':'';
    return peak(earlier)+' → '+peak(later)+freshness;
  }
  // Bound CLI fanout even for a multi-rule card.
  const [[total,fast],[active,idle],[wait,minute,five]]=await Promise.all([
    (async()=>[await metric('PG_ConnectionTotal'),await metric('PG_ConnectionTotal',5)])(),
    (async()=>[await metric('PG_ConnectionActive'),await metric('PG_ConnectionIdle')])(),
    (async()=>[await metric('PG_ConnectionWaiting'),await metric('PG_one_minute_transactions'),
      await metric('PG_five_minutes_transactions')])(),
  ]);
  signal?.throwIfAborted();
  return [
    {label:'数据库连接',value:'配置目标 RDS PostgreSQL 当前实例连接上限 '+limit+'。通知前 10 至 5 分钟 → 最近 5 分钟，60 秒采样峰值（个，非利用率）：总连接 '+total+'，活跃 '+active+'，空闲 '+idle+'。5 秒总连接峰值 '+fast+'。聚合值可含小数，不能认定为告警触发值。'},
    {label:'事务与等待',value:'同一目标和两个窗口，60 秒采样峰值（个）：等待连接 '+wait+'，执行超 1 分钟事务 '+minute+'，超 5 分钟事务 '+five+'。缺样不能当作零；聚合统计不能证明连接泄漏。'},
  ];
}
