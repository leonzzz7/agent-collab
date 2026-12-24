import {execFile} from 'node:child_process';
import {basename,isAbsolute} from 'node:path';

const sha=/^[a-f0-9]{40}$/;
const trustedRevision=v=>typeof v==='string'&&sha.test(v);
const gap=value=>({label:'代码缺口',value});

// Each summary is fixed locally. Require the function and the corresponding
// branch in the same immutable blob, never expose source lines or file names.
const checks={
  workerPool:['store/db','WorkerMaxConns',/return int32\(min\(24, workerReserveConns\+max\(0, concurrency\/4\)\)\)/,'每个 Worker 业务连接池上限不超过 24，实际值取决于并发配置'],
  leasePool:['store/db','LeaseMaxConns',/return int32\(max\(2, \(concurrency\+7\)\/8\)\)/,'每个 Worker 的续租池至少 2 个连接，每 8 个并发槽位一个，向上取整'],
  register:['auth/email_service','Register',/if mode == RegistrationClosed \{\s+return LoginResult\{\}, ErrRegistrationClosed/,'注册入口在事务前读取模式，关闭时拒绝注册'],
  verify:['auth/email_service','RequestCode',/if err := s\.checkHumanVerification\(ctx, policy, sourceIP, humanToken\); err != nil \{\s+return EmailCodeIssued\{\}, err/,'获取邮箱验证码前检查人机验证，校验失败即返回'],
  credit:['credits/store','Complete',/if item\.State == target \{\s+return nil\s+\}\s+if item\.State != "pending" \{\s+return ErrConflict/,'积分明细已达目标状态时幂等返回，其他非待处理状态报冲突'],
  retries:['agent/model/openaicompatible/provider','GenerateStream',/if retryable && !observed && ctx\.Err\(\) == nil \{\s+if diagnostics\.status == http\.StatusTooManyRequests \{/,'兼容接口在可重试、未观察到输出且上下文有效时进入重试判断，限流单独退避'],
  tokens:['agent/model/openaicompatible/stream','parseStream',/if input := firstReported\(chunk\.Usage\.PromptTokens, chunk\.Usage\.InputTokens\); input != nil \{\s+usage\.InputTokens, usage\.InputTokensReported = \*input, true/,'兼容流式接口有上游输入用量时才标记输入已上报'],
  status:['agent/model/openaicompatible/provider','statusError',/case status >= 500:\s+return unavailableError\(\), true/,'兼容接口把上游 5xx 归为不可用并标记可重试'],
  queue:['task/outbox','dispatchRow',/if enqueueErr != nil && !errors\.Is\(enqueueErr, asynq\.ErrTaskIDConflict\) \{\s+return d\.retry\(ctx, row, enqueueErr\)/,'入队失败时，除任务标识冲突外进入重试路径'],
  expiry:['task/lease','failExpired',/if err := tx\.Commit\(ctx\); err != nil \{[^}]+\}\s+(?:\/\/[^\n]+\s+)*slog\.WarnContext\(ctx, "run lease expired"/,'租约过期警告出现在过期失败事务提交后，需向前核对心跳'],
  stall:['task/diagnostics','reportStall',/if gap > stallFactor\*interval \{\s+logger\.WarnContext\(ctx, "process stall detected"/,'检测循环间隔超过设定倍数时记录进程停顿'],
  pool:['store/db','TraceAcquireEnd',/if wait < slowAcquire \{\s+return\s+\}\s+stat := pool\.Stat\(\)\s+slog\.WarnContext\(ctx, "database connection wait"/,'连接获取耗时达到慢等待阈值时告警，需另查是否获取成功'],
  payment:['monitoring/payment_rules','paymentReadings',/if facts\.Version != 1 \|\| !facts\.CollectedAt\.Truncate\(time\.Minute\)\.Equal\(cutoff\) \{\s+return nil, ErrGap/,'支付统计版本不符或采集分钟不匹配时标记数据缺口'],
};
const rules=new Map([
  ['关闭期间注册成功',['register']],['注册量异常',['register','verify']],['集中注册',['verify']],
  ['注册失败率异常',['register','verify','pool']],['账号积分消耗异常',['credit']],
  ['账号对话调用量异常',['retries']],['账号对话 Token 异常',['tokens','retries']],
  ['模型调用异常',['retries','status']],['供应商渠道异常',['status','retries']],
  ['执行失败率异常',['expiry','stall','pool']],['排队等待过久',['queue','pool','stall']],
  ['付款后履约超时',['payment']],['退款通道异常',['payment']],['支付尝试积压',['payment']],['退款审核超时',['payment']],
  ['云监控 数据库连接数',['pool','workerPool','leasePool']],['云监控 CPU 使用率',['stall']],['云监控 内存使用率',['stall']],
  ['云监控 Redis 内存使用率',['queue']],['云监控告警',['pool','stall','queue']],
]);

function read(bin,args,{input,signal,env,limit=262144}){
  return new Promise((resolve,reject)=>{
    const child=execFile(bin,args,{signal,env,encoding:'buffer',timeout:7000,maxBuffer:limit},
      (error,data)=>error?reject(error):resolve(data));
    child.stdin.on('error',reject);
    child.stdin.end(input);
  });
}

// The workflow's head SHA may differ from its requested deployment SHA.
// Extract just the immutable receipt in memory, including for web-only runs.
const unzip=[
  'import io,sys,zipfile',
  'z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read(65536)))',
  'if z.namelist()!=["result.json"] or z.getinfo("result.json").file_size>16384: sys.exit(1)',
  'sys.stdout.buffer.write(z.read("result.json"))',
].join('\n');

async function receipt(c,created,signal,run){
  if(!Number.isSafeInteger(created)||!isAbsolute(c.gh)||basename(c.gh)!=='gh'||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repo)||c.repo.includes('..'))return null;
  const api=path=>run(c.gh,['api','--hostname','github.com','--method','GET','repos/'+c.repo+'/actions/'+path],
    {signal,limit:65536});
  const latest=JSON.parse(await api('workflows/prod.yml/runs?per_page=1')).workflow_runs?.[0];
  if(latest?.status!=='completed'||latest.conclusion!=='success'||!Number.isSafeInteger(latest.id)||
    !Number.isSafeInteger(latest.run_attempt)||!(Date.parse(latest.updated_at)<=created))return null;
  const artifacts=JSON.parse(await api('runs/'+latest.id+'/artifacts')).artifacts;
  const items=artifacts.filter(a=>a.name==='prod-release-result-'+latest.id&&!a.expired);
  if(items.length!==1||!Number.isSafeInteger(items[0].id)||!(items[0].size_in_bytes<=65536))return null;
  const input=await api('artifacts/'+items[0].id+'/zip');
  const record=JSON.parse(await run('/usr/bin/python3',['-I','-c',unzip],{input,signal,limit:16384}));
  if(record.runtime!=='cn-production'||record.status!=='success'||record.stage!=='complete'||
    record.receipt_id!==latest.id+'-'+latest.run_attempt||!['web','full'].includes(record.scope)||
    record.operation==='alpha_import')return null;
  return record.backend_release??(record.scope==='full'?record.release:null);
}

function evidence(source,check){
  const [,name,pattern,summary]=check;
  const start=new RegExp('^func (?:\\([^\\n)]+\\) )?'+name+'\\(','m').exec(source);
  if(!start)return null;
  const end=source.indexOf('\n}',start.index);
  if(end<0)return null;
  const match=pattern.exec(source.slice(start.index,end));
  if(!match)return null;
  const line=source.slice(0,start.index+match.index).split('\n').length;
  return {label:'代码证据',value:name+' 第 '+line+' 行，'+summary+'。'};
}

export async function collectCode(alert,config,{signal,execute=read}={}){
  signal?.throwIfAborted();
  const alerts=Array.isArray(alert)?alert:[alert];
  const keys=[...new Set(alerts.flatMap(a=>rules.get(a?.rule)||[]))];
  if(!keys.length)return [gap('该指标无已核验的应用代码映射')];
  if(typeof config?.project!=='string'||!isAbsolute(config.project))return [gap('未配置本机代码库')];
  if(config.revision==='mixed')return [gap('时间窗内采样版本不一致或未匹配发布记录，无法唯一归属')];
  const budget=AbortSignal.timeout(18000);
  const bounded=signal?AbortSignal.any([signal,budget]):budget;
  try{
    const revision=config.revision??await receipt(config,alerts[0]?.created,bounded,execute);
    if(!trustedRevision(revision))return [gap('无法核实通知时的生产后端版本')];
    const git=args=>execute('/usr/bin/git',['--no-replace-objects','-C',config.project,'cat-file',...args],
      {signal:bounded,env:{PATH:'/usr/bin:/bin',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''}});
    if(String(await git(['-t',revision])).trim()!=='commit')return [gap('本机缺少对应后端提交')];
    const result=[{label:'代码版本',value:(config.revision?'生产日志采样镜像':'最近成功发布回执，未核实实时进程')+'，后端提交 '+revision.slice(0,8)+'。代码路径需结合日志核实是否执行。'}];
    const sources=new Map();
    for(const key of keys){
      bounded.throwIfAborted();
      const check=checks[key],path=check[0];
      if(!sources.has(path)){
        const blob=await git(['blob',revision+':backend/internal/'+path+'.go']).catch(()=>null);
        bounded.throwIfAborted();
        sources.set(path,blob?String(blob):'');
      }
      result.push(evidence(sources.get(path),check)??gap(check[1]+' 对应条件未在此版本核实'));
      if(key==='workerPool'){
        const api=sources.get(path).match(/^\s*APIMaxConns\s*=\s*(\d{1,4})\s*$/m)?.[1];
        const scheduler=sources.get(path).match(/^\s*SchedulerMaxConns\s*=\s*(\d{1,4})\s*$/m)?.[1];
        if(api&&scheduler&&sources.get(path).includes('PoolLimits{API: APIMaxConns, Scheduler: SchedulerMaxConns,'))
          result.push({label:'代码证据',value:'每副本业务池代码上限 API '+api+'、调度 '+scheduler+'。未获得 Worker 实际并发参数，不能推算全服务连接池总额。'});
      }
    }
    return result;
  }catch{
    signal?.throwIfAborted();
    return [gap('生产回执或对应提交不可读，不能认定线上代码行为')];
  }
}
