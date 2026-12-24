import {createHash} from 'node:crypto';

// Match the production monitor's controlled vocabulary. These are the only
// labels that may leave the parser; the card body and action URLs stay local.
const appRules = new Set([
  '关闭期间注册成功', '注册量异常', '集中注册', '注册失败率异常', '账号积分消耗异常',
  '账号对话调用量异常', '账号对话 Token 异常', '模型调用异常', '供应商渠道异常',
  '执行失败率异常', '排队等待过久', '付款后履约超时', '退款通道异常', '支付尝试积压', '退款审核超时',
]);
const stages = new Map([
  ['预警汇总', 'warning_15'], ['预警 30 分钟未认领', 'warning_30'], ['预警 60 分钟未认领', 'warning_60'],
  ['严重告警', 'critical'], ['严重告警 5 分钟未认领', 'critical_5'], ['告警恢复', 'recovery'],
]);
const cloudRules = new Set(['CPU 使用率', '内存使用率', '磁盘使用率', '数据库连接数', 'Redis 内存使用率']);
export function knownAlert({kind,stage,rule,severity,created}){
  return Number.isSafeInteger(created)&&created>0&&['critical','warning'].includes(severity)
    &&[...stages.values()].includes(stage)&&stage.split('_')[0]===severity
    &&(kind==='app'?appRules.has(rule):kind==='cloud'&&(rule==='云监控告警'||
      [...cloudRules].some(metric=>rule==='云监控 '+metric)));
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const nonProduction = /演练|测试|联调|压测|无需处置|无需处理|隔离数据|非生产|预发布|开发环境|沙箱|可复核注册基线|读取不完整|\b(?:alpha|beta|test|testing|sandbox|dev|development|staging|drill|demo|uat|qa|non-?prod)\b/i;

function parseApp(lines, stage, created, origin) {
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]+\/?$/i.test(origin)) return [];
  const prefix = origin.replace(/\/$/, '') + '/admin/monitoring?tab=alerts&alert_id=';
  // Production sends at most 40 pairs per delivery, including batched recoveries.
  if (lines.length % 2 !== 1 || lines.length > 81) return [];
  const alerts = new Map();
  for (let i = 1; i < lines.length; i += 2) {
    const rule = lines[i].match(/^(.+?) · (?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) (?:[01]\d|2[0-3]):[0-5]\d 北京时间$/)?.[1];
    if (!appRules.has(rule) || !lines[i + 1].startsWith(prefix)) return [];
    const id = lines[i + 1].slice(prefix.length).toLowerCase();
    if (!uuid.test(id) || id === '00000000-0000-0000-0000-000000000000') return [];
    if (alerts.has(id) && alerts.get(id).rule !== rule) return [];
    alerts.set(id, {kind:'app', id, severity:stage.split('_')[0], stage, rule, created});
  }
  return [...alerts.values()];
}

// Feishu wraps the same Aliyun incident in multiple buttons. Session IDs
// change on recovery. Inspect only the two fixed URL shapes, never follow them.
function incidentKey(link) {
  if (link.startsWith('https://applink.feishu.cn/client/web_url/open?')) {
    const targets = new URL(link).searchParams.getAll('url');
    if (targets.length !== 1) return null;
    link = targets[0];
  }
  return link.match(/^https:\/\/cmsalert\.console\.aliyun\.com\/region\/([a-z0-9-]{2,40}\/incident\/[\w-]{1,128})(?:\?[^#\s]*)?$/)?.[1] ?? null;
}

function parseCloud(lines, created) {
  const headers = lines.slice(0, 2).map(line =>
    line.match(/^(?:【生产】)?IKIGEN(?: · 生产 · | )云监控 · (?:生产 · )?(严重告警|预警|预警汇总|告警恢复)$/)
  ).filter(Boolean);
  if (headers.length !== 1) return [];
  const stage = stages.get(headers[0][1]) ?? 'warning_15';
  const ids = new Set(), rules = new Set(), resources = new Set(), starts = new Set();
  for (const line of lines) {
    const field = line.replace(/[*\x60]/g, '');
    if (/^(?:环境|运行环境|environment|env)[：:\s]/i.test(field) &&
        !/^(?:环境|运行环境|environment|env)[：:\s]+(?:生产|生产环境|prod|production)$/i.test(field)) return [];
    const event = field.match(/^(?:事件编号|事件 ID|事件ID|告警 ID|告警ID|Incident ID)[：:\s]+([\w-]{1,128})$/i);
    if (event) ids.add('event/' + event[1]);
    const metric = field.match(/^(?:规则名称|告警规则|指标名称|监控指标)[：:\s]+(.+)$/)?.[1];
    if (cloudRules.has(metric)) rules.add(metric);
    const resource = field.match(/^(?:资源ID|资源 ID|实例ID|实例 ID)[：:\s]+([\w.-]{1,128})$/)?.[1];
    if (resource) resources.add(resource);
    const start = field.match(/^(?:首次触发时间|首次告警时间|开始时间)[：:\s]+(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)(?: 北京时间)?$/)?.[1];
    if (start) starts.add(start);
  }
  const incidents = new Set();
  for (const [,link] of lines.join('\n').matchAll(/\[[^\]\n]{1,32}\]\((https?:\/\/[^\s)]+)\)/g)) {
    const key = incidentKey(link);
    if (!key) return [];
    incidents.add(key);
  }
  if (incidents.size > 1 || ids.size > 1 || rules.size > 1) return [];
  const [metric] = rules;
  let key = [...incidents][0] ?? [...ids][0];
  if (!key && metric && resources.size === 1 && starts.size === 1)
    key = JSON.stringify([metric, ...resources, ...starts]);
  if (!key) return [];
  const id = 'cloud-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
  const simulated=/^【模拟告警[｜】]/.test(lines[0]);
  return [{kind:'cloud', id:simulated?'sim-'+id:id, severity:stage.split('_')[0], stage, rule:metric?'云监控 '+metric:'云监控告警', created,
    ...(simulated?{simulated:true}:{})}];
}

// The caller must verify the chat, platform sender and completeness first.
export function parseAlerts(text, created, config = {}) {
  if (typeof text !== 'string' || text.length > 20000 || !Number.isSafeInteger(created) || created <= 0) return [];
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || nonProduction.test(text.replace(/https?:\/\/\S+/g,''))) return [];
  const header = lines[0].replace(/\s+(?:@_all|@all|@所有人|@参与者|<at user_id="all">所有人<\/at>)$/, '');
  const prefix = 'IKIGEN · 生产 · 应用监控 · ';
  if (!header.startsWith(prefix)) return parseCloud(lines, created);
  const stage = stages.get(header.slice(prefix.length));
  return stage ? parseApp(lines, stage, created, config.origin) : [];
}
