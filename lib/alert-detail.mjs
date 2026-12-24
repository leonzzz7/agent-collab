// Probe only the deployment selected in local configuration. The admin alert
// detail endpoint also exposes account and operator data, so never call it or
// use a URL, token, or query supplied by the notification.
const paths = [
  ['/healthz', '应用存活', null],
  ['/readyz', '应用就绪', 'not_ready'],
  ['/monitorz', '监控链路', 'unavailable'],
];

async function probe(origin, [path, label, failure], signal) {
  const unknown = {label, value: '未能核实'};
  try {
    const response = await fetch(origin + path, {
      method: 'GET', redirect: 'error', credentials: 'omit', signal,
      headers: {accept: 'application/json'},
    });
    const size = Number(response.headers.get('content-length'));
    if (!response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')
      || size > 1024 || ![200,503].includes(response.status)) {
      await response.body?.cancel();
      return unknown;
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 1024) return unknown;
      chunks.push(chunk);
    }
    const body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    if (response.status === 200 && body?.status === 'ok') return {label, value:'当前通过'};
    if (failure && response.status === 503 && body?.status === failure) return {label, value:'当前未通过'};
  } catch {
    // A timeout or transport failure does not prove that the application is down.
  }
  return unknown;
}

export async function collectDetail(alert, config, {signal} = {}) {
  if (alert?.kind !== 'app' || signal?.aborted) return [];
  const rows = [];
  const origin = config?.origin;
  if (config?.enabled === true && typeof origin === 'string'
    && /^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(origin)) {
    const limit = AbortSignal.timeout(4000);
    const budget = signal ? AbortSignal.any([signal, limit]) : limit;
    const selected = config.monitorProbe === true ? paths : paths.slice(0, 2);
    rows.push(...await Promise.all(selected.map(path => probe(origin, path, budget))));
  }
  rows.push({label:'事件详情',value:'未接入专用只读查询，命中次数、阈值及恢复状态需在监控后台核实'});
  return rows;
}
