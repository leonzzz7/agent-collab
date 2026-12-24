import {collectTrend} from './alert-evidence.mjs';
import {collectPools} from './alert-logs.mjs';
import {collectRds} from './alert-rds.mjs';
import {collectRules} from './alert-rules.mjs';
import {checkNames} from './alert-contract.mjs';

export function initialChecks(alerts,rows){
  const names=new Set();
  if(alerts.some(a=>a.kind==='cloud')){
    names.add('alertRules');
    names.add('metricTrend');
  }
  const database=alerts.some(a=>a.rule==='云监控 数据库连接数')||
    rows.some(r=>r.label.startsWith('生产日志')&&r.value.includes('数据库连接等待')||
      r.label.startsWith('RDS ')&&/(?:CPU|内存|连接) (?:9\d|100)\.\d%/.test(r.value));
  if(database){
    names.add('metricTrend');
    names.add('rdsConnections');
    names.add('poolLimits');
  }
  return [...names];
}

// Model selections have no arguments. Never pass a command, resource,
// region, credential or time window selected by the model to an adapter.
export async function runChecks(alert,policy,names,signal){
  const bounded=AbortSignal.timeout(26000);
  const opts={signal:signal?AbortSignal.any([signal,bounded]):bounded};
  const actions={
    alertRules:()=>alert.kind==='cloud'?collectRules(alert,policy.cloud,opts):
      [{label:'告警规则',value:'应用规则来自业务监控，未接入事件详情读取，不与云监控规则混用'}],
    metricTrend:()=>collectTrend(alert,policy.cloud,opts),
    rdsConnections:()=>collectRds(alert,policy.cloud,opts),
    poolLimits:()=>collectPools(alert,policy.logs,opts),
  };
  const selected=checkNames.filter(key=>names.includes(key));
  const results=[];
  // Two adapters per wave, one bounded attempt per check.
  for(let i=0;i<selected.length;i+=2){
    signal?.throwIfAborted();
    results.push(...await Promise.all(selected.slice(i,i+2).map(async key=>{
      try{
        opts.signal.throwIfAborted();
        return await actions[key]();
      }catch{
        signal?.throwIfAborted();
        return [{label:'补查结果',value:key+(bounded.aborted?' 查询超时':' 只读查询失败')}];
      }
    })));
  }
  return [...results.flat(),{label:'补查结果',value:'本轮已核查 '+selected.join('、')}];
}

export function verdict(alerts,rows,result){
  const simulated=alerts.some(a=>a.simulated||a.id?.startsWith('sim-'));
  const cloud=alerts[0].kind==='cloud';
  const matched=rows.some(r=>r.label==='触发记录'&&r.value.startsWith('已匹配'));
  const trigger=rows.find(r=>r.label==='触发记录')?.value;
  const status=simulated?'模拟告警，没有真实触发值。现场采样仅作对照。':
    cloud?(matched?'云监控触发记录已核实。':'云监控触发尚未证实。')+(trigger||'缺少可关联的触发记录。'):
      '应用告警来源已核验。'+(rows.some(r=>r.label==='事件详情'&&r.value.includes('未接入'))?'事件详情未接入。':'');
  const needsFix=!simulated&&result.needsFix;
  const decision=needsFix?'建议修复，尚未执行，等待本人确认。':
    simulated?'本次模拟无需修复。':result.uncertain?'证据不足，暂不能判定需要修复。':'依据现有证据，暂不建议修复。';
  return {needsFix,body:['**告警核验** '+status,'**是否需要修复** '+decision,'',result.body].join('\n')};
}
