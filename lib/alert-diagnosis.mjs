// Each entry describes a hypothesis and the evidence needed to confirm it.
// The notification contains neither an actual threshold nor a measured value.
const guidance=new Map([
  ['关闭期间注册成功','注册开关可能未覆盖全部入口。核对开关生效时间和成功记录，确认后修复遗漏的注册校验。'],
  ['注册量异常','流量变化或基线偏移。对比七日同期样本、渠道分布和活动时间。'],
  ['集中注册','可能存在来源集中或共享出口。核对来源分布和成功率，先排除正常活动流量。'],
  ['注册失败率异常','可能是验证服务或注册接口异常。按错误类型比较验证码、限流和写入失败占比。'],
  ['账号积分消耗异常','可能是用量突增或重复扣费。核对消耗流水与成功请求数，按业务单号检查幂等。'],
  ['账号对话调用量异常','可能是请求突增或重试放大。对比独立会话数、请求数和重试率。'],
  ['账号对话 Token 异常','可能是上下文增长或重复生成。分开核对输入、输出和单轮消耗。'],
  ['模型调用异常','可能是上游限流、超时或重试放大。按模型比对错误码、调用量和延迟。'],
  ['供应商渠道异常','可能是单一渠道可用性下降。对比各渠道超时、限流和服务端错误占比。'],
  ['执行失败率异常','可能是上游调用失败或执行租约中断。核对失败码分布、执行进程心跳与数据库等待。'],
  ['排队等待过久','可能是任务到达速度超过处理速度。比对入队量、可用执行槽、最长等待和调度心跳。'],
  ['付款后履约超时','可能是支付回调或履约积压。先核对支付状态、履约记录和幂等结果，避免重复发放。'],
  ['退款通道异常','可能是渠道拒绝或回执延迟。先核对渠道终态与本地退款流水，避免重复退款。'],
  ['支付尝试积压','可能是异步回调或对账延迟。按渠道核对未决记录的账龄和回调成功率。'],
  ['退款审核超时','可能是审批队列积压。核对待审数量、最早入队时间和审批通知投递。'],
  ['云监控 CPU 使用率','核对热点进程、请求突增与慢查询是否同时出现。'],
  ['云监控 内存使用率','核对常驻内存增长、缓存占用和内存回收。'],
  ['云监控 磁盘使用率','若磁盘持续增长，先定位增长来源，确认保留要求后再决定清理或扩容。'],
  ['云监控 数据库连接数','仅在持续高占用且伴随连接等待时考虑调整容量。长事务引发的占用应优先缩短事务。'],
  ['云监控 Redis 内存使用率','核对大键、过期策略与淘汰量。'],
  ['云监控告警','以可关联的事件和指标为准，无法确认告警对象时不变更生产配置。'],
]);

export function diagnose(alerts,evidence){
  const first=alerts[0],rules=[...new Set(alerts.map(a=>a.rule))];
  const summary=rules.join('、')+(alerts.length>1?'（'+alerts.length+' 项）':'');
  if(first.severity==='recovery')return {needsFix:false,
    body:'**监控已发出恢复通知**\n'+summary+'。建议观察下一个监控周期，确认没有反复或遗留积压。'};
  const high=[];
  for(const row of evidence){
    const resource=row.label.match(/^(ECS|RDS|Redis) /)?.[1];
    if(resource)for(const match of row.value.matchAll(/(CPU|内存|连接) [\d.]+%（\d+ 点，其中 \d+ 点达到 90%）/g))
      high.push(resource+' '+match[1]);
  }
  const unavailable=evidence.some(r=>r.label==='应用就绪'&&r.value==='当前未通过');
  const findings=[];
  const logs=evidence.find(r=>r.label==='生产日志 · 通知前 5 分钟')?.value||'';
  const checked=name=>evidence.some(r=>r.label==='代码证据'&&r.value.startsWith(name+' '));
  const execution=rules.some(r=>['执行失败率异常','排队等待过久','云监控 数据库连接数'].includes(r));
  if(execution&&logs.includes('数据库连接等待')&&checked('TraceAcquireEnd')){
    findings.push('日志出现连接等待，代码仅在获取耗时超过阈值时记录它。先比对连接占用与慢事务，若确认连接长期被占用，缩短事务并复查等待和失败率。');
  }
  if(execution&&logs.includes('任务租约过期')&&checked('failExpired')){
    findings.push('存在租约过期，日志在失败提交后才记录。向前核对心跳中断、进程停顿和连接等待，定位最早异常，再验证续租间隔。');
  }
  if(rules.some(r=>['模型调用异常','供应商渠道异常','账号对话调用量异常'].includes(r))
    &&logs.includes('上游 429')&&checked('GenerateStream')){
    findings.push('采样命中上游限流。核对退避期间的重试量，若存在并发放大，建议限制并发和重试预算，再比较限流比例和成功率。');
  }
  if(unavailable)findings.push('应用当前未就绪，优先定位未通过的依赖检查，修复后复核就绪状态。');
  if(high.length)findings.push(high.join('、')+' 多个采样点峰值达到 90%，可能有资源压力。先定位负载来源，若持续饱和再评估限流或扩容。');
  if(!findings.length)findings.push('现有采样无法确定根因。');
  const title=(first.severity==='critical'?'严重告警':'预警')+(alerts.length>1?'（'+alerts.length+' 项）':'');
  const facts=evidence.map(r=>'- '+r.label+'｜'+r.value);
  const advice=rules.map(rule=>'- '+rule+' · '+guidance.get(rule));
  const body=['**'+title+' · 只读排查**',...findings,'','**排查建议**',...advice,'','**已核对与待核实**',...facts].join('\n');
  return {body,needsFix:unavailable||rules.includes('关闭期间注册成功')||
    (first.kind==='cloud'&&first.severity==='critical'&&high.length>0)};
}
