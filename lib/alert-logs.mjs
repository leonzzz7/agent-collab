import {execFile} from 'node:child_process';
import {lstatSync,readFileSync} from 'node:fs';
import {isIPv4} from 'node:net';
import {isAbsolute} from 'node:path';

const projection=readFileSync(new URL('./alert-journal.py',import.meta.url),'utf8');
const pools=readFileSync(new URL('./alert-pools.py',import.meta.url),'utf8');
const names={
  errors:'错误级别',server:'HTTP 5xx',limited:'HTTP 429',pool:'数据库连接等待',
  lost:'执行租约丢失',expired:'任务租约过期',heartbeat:'心跳失败',stall:'进程停顿',
  queue:'入队延迟',image:'图像供应商请求失败',auth:'认证后端失败',cost:'成本对账延迟',
  config:'配置刷新失败',video:'视频队列不可用',model:'模型请求失败',
  modelLimited:'其中上游 429',modelServer:'其中上游 5xx',modelTimeout:'其中超时',
};
function readJournal(config,end,signal,poolOnly=false){
  const key=lstatSync(config.key);
  if(!key.isFile()||key.uid!==process.getuid()||(key.mode&0o777)!==0o600)throw Error();
  const args=['-F','/dev/null','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
    '-o','IdentitiesOnly=yes','-o','UpdateHostKeys=no','-o','ForwardAgent=no','-o','IdentityAgent=none',
    '-o','ClearAllForwardings=yes','-o','ConnectTimeout=5','-i',config.key,'root@'+config.host,
    '/usr/bin/timeout','10','/usr/bin/python3','-I','-B','-S','-',String(end)];
  // Only the bundled projection is passed on stdin. No alert content is a
  // command, a query, or a selector. No scripts are installed on the host.
  return new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/ssh',args,{signal,timeout:16000,maxBuffer:8192,encoding:'utf8'},
      (err,out)=>err?reject(err):resolve(out));
    child.stdin.on('error',()=>reject(Error('journal input failed')));
    child.stdin.end(poolOnly?pools:projection);
  });
}

export async function collectPools(alert,config,{signal,read=readJournal}={}){
  const missing=[{label:'连接池上限',value:'未能核实当前生产副本和代理挂载参数'}];
  if(config?.enabled!==true||!isIPv4(config.host)||typeof config.key!=='string'||!isAbsolute(config.key)
    ||!Number.isSafeInteger(alert?.created))return missing;
  try{
    signal?.throwIfAborted();
    const d=JSON.parse(await read(config,Math.floor(alert.created/1000),signal,true));
    const integer=x=>Number.isSafeInteger(x)&&x>=0&&x<=999999;
    const {api,worker,scheduler,video}=d.counts;
    if(![api,worker,scheduler,video].every(n=>integer(n)&&n<=100))return missing;
    const limits=[d.app,d.batch].every(pair=>Array.isArray(pair)&&pair.length===2&&pair.every(integer))&&integer(d.clients)
      ?'PgBouncer 挂载配置的服务端额度为应用 '+d.app.join('+')+'、批处理 '+d.batch.join('+')+'（常规+预留），客户端上限 '+d.clients+'；不等于实际占用或数据库上限'
      :'未能核实代理挂载参数';
    return [{label:'连接池上限',value:'当前运行副本 API '+api+'、Worker '+worker+'、调度 '+scheduler+'、视频 '+video+'。'+limits}];
  }catch{signal?.throwIfAborted();return missing;}
}

function summary(sample){
  if(!sample||typeof sample!=='object'||Array.isArray(sample))throw Error();
  const count=key=>{
    const n=Object.hasOwn(sample,key)?sample[key]:0;
    if(!Number.isSafeInteger(n)||n<0||n>4000)throw Error();
    return n;
  };
  if(count('valid')>count('seen')||count('api')+count('worker')+count('scheduler')+count('video-tickets')!==count('valid'))throw Error();
  if(!count('valid'))return '没有可核验的生产样本，无法判断';
  const hits=Object.entries(names).filter(([k])=>count(k)).map(([k,name])=>name+' '+count(k));
  return [count('valid')+'/'+count('seen')+' 条有效'+(count('truncated')?'（有截断，API 和后台各限 2000 条）':''),
    'API '+count('api')+'、Worker '+count('worker')+'、调度 '+count('scheduler')+'、视频 '+count('video-tickets'),
    'HTTP '+count('http')+' 次',hits.join('，')||'样本未命中预设异常'].join('，');
}

export async function collectLogs(alert,config,{signal,read=readJournal}={}){
  const missing=value=>({rows:[{label:'生产应用日志',value}]});
  if(config?.enabled!==true||!isIPv4(config.host)||typeof config.key!=='string'||!isAbsolute(config.key))
    return missing('未配置已核验的生产入口');
  const end=Math.floor(alert?.created/1000),age=Date.now()-alert?.created;
  if(!Number.isSafeInteger(alert?.created)||age< -60000||age>1800000)return missing('时间窗无效，未查询');
  try{
    signal?.throwIfAborted();
    const data=JSON.parse(await read(config,end,signal));
    if(data.end!==end||!Array.isArray(data.versions)||data.versions.length>2)throw Error();
    const rows=[{label:'生产日志 · 通知前 5 分钟',value:summary(data.current)},
      {label:'生产日志 · 再前 5 分钟',value:summary(data.previous)}];
    const [sha]=data.versions;
    const revision=!data.current.valid?undefined:
      data.versions.length===1&&typeof sha==='string'&&/^[0-9a-f]{40}$/.test(sha)?sha:'mixed';
    if(revision==='mixed')rows.push({label:'镜像核对',value:'采样镜像与当前发布记录未完全对应，无法绑定单一版本'});
    return {rows,revision};
  }catch{
    signal?.throwIfAborted();
    return missing('只读查询失败或返回无法核验，不能据此排除故障');
  }
}
