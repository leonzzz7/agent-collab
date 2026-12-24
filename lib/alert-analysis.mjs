import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation} from './codex-bridge.mjs';
import {knownAlert} from './alert-parser.mjs';
import {fields,checkNames} from './alert-contract.mjs';

const labels=new Set(['应用存活','应用就绪','监控链路','事件详情','云监控','ECS','RDS','Redis',
  '生产日志 · 通知前 5 分钟','生产日志 · 再前 5 分钟','生产应用日志','镜像核对',
  '代码版本','代码证据','代码缺口','生产日志与代码','应用探针',
  '告警来源','补查结果','告警规则','触发记录','指标趋势','数据库连接','事务与等待','连接池上限',
  ...['ECS','RDS','Redis'].map(k=>k+' 通知前 5 分钟采样峰值')]);

// The only producers are fixed projections, not card text or host responses.
// Reject unsafe fields outright rather than trying to repair a model reply.
function safe(value){
  return typeof value==='string'&&value.trim().length>0&&value.length<=640
    &&!(/[\x00-\x1f\x7f@＠<>[\]{}\\\x60$|]|\p{Cf}|https?:|www\.|(?:\d{1,3}\.){3}\d{1,3}|\d{11,}|[\w-]{38,}|(?:om|oc|ou|cli|sk)[_-][a-z0-9_-]+|(?:token|secret|password|api[_-]?key)\s*[:=]|(?:^|\s)(?:ssh|curl|sudo|kubectl|docker|aliyun|git)\s|(?:已完成|已经|已)(?:修复|重启|发布|执行|回滚|扩容|部署)/iu.test(value));
}
function checked(text){
  const parsed=JSON.parse(text),a=parsed.assessment;
  if(Object.keys(parsed).length!==2||!Array.isArray(parsed.checks)||parsed.checks.length>4||
    !parsed.checks.every(name=>checkNames.includes(name))||!a||Object.keys(a).length!==fields.length+1||
    typeof a.needsFix!=='boolean'||!fields.every(f=>safe(a[f])&&
      !/(?:\/Users\/|\/home\/|\/opt\/|\/etc\/|\.pem\b|\b(?:journalctl|systemctl|kubectl|sudo|chmod|docker|psql|curl|wget|ssh)\s|\b(?:select|delete)\s+.+\s+from\b)/iu.test(a[f])))
    throw Error('分析结果未通过核验');
  return {...a,checks:[...new Set(parsed.checks)]};
}

export async function analyzeAlerts(alerts,rows,config,signal,run=runConversation){
  if(!alerts.length||alerts.length>40||!alerts.every(knownAlert)||!rows.length||rows.length>40||
    !rows.every(r=>labels.has(r.label)&&safe(r.value)))throw Error('缺少可信值班证据');
  if(!rows.some(r=>r.label==='代码证据'||r.value.includes('条有效')||
    r.value.includes('%（')||/^当前(未)?通过$/.test(r.value)))throw Error('无可用采样或代码依据');
  const input={
    alerts:alerts.map(({kind,severity,stage,rule,created})=>({kind,severity,stage,rule,created})),
    evidence:rows.map(({label,value})=>({label,value})),
  };
  signal?.throwIfAborted();
  const project=mkdtempSync(join(tmpdir(),'alert-analysis-'));
  try{
    const {codexBin,codexHome,model,replyTone}=config;
    const result=await run({runtime:'codex',project},'alert',JSON.stringify(input),
      {config:{codexBin,codexHome,model,replyTone,timeoutMs:60000},signal});
    signal?.throwIfAborted();
    if(!result.completed||result.clientRequests?.length)throw Error('分析未正常结束');
    return checked(result.text);
  }finally{rmSync(project,{recursive:true,force:true});}
}

export function renderAssessment(alerts,rows,assessment){
  const {cause,evidence,advice,verification,needsFix}=assessment;
  const subject=[...new Set(alerts.map(a=>a.rule))].join('、');
  const title=alerts[0].severity==='critical'?'严重告警':'预警';
  const facts=rows.filter(r=>['代码版本','代码缺口','镜像核对','告警规则'].includes(r.label)||
    r.label!=='触发记录'&&r.value.length<150&&/截断|无法判断|未能核实|未接入|查询失败|无有效样本|未配置/.test(r.value));
  const body=['**'+title+' · '+subject+'**','**原因判断** '+cause,'**依据** '+evidence,
    '**修复建议** '+advice,'**验证方法** '+verification,
    ...facts.map(r=>'- '+r.label+'｜'+r.value)].join('\n');
  return {body,needsFix,uncertain:/无法确认|证据不足|尚未核实|尚不能确定|无法判断/.test(cause)};
}
