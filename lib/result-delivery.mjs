const identity=value=>typeof value==='string'&&/^ou_[\w-]+$/.test(value);
const protectedStates=new Set(['paused','cancelled','uncertain']);
const hasProgress=store=>store.all('PRAGMA table_info(jobs)').some(column=>column.name==='progress');

function outputs(progress){
  let value;try{value=JSON.parse(progress);}catch{return [];}
  if(value?.version!==1||!Array.isArray(value.outputs))return [];
  return [...new Set(value.outputs.filter(id=>typeof id==='string'&&id.length>0&&id.length<=200))];
}

// Delivery remains separate from execution. This projection never includes the
// result body or creates another executor turn.
export function resultDeliveryStatus(store,jobId){
  if(!hasProgress(store))return [];
  const job=store.one('SELECT progress FROM jobs WHERE id=?',jobId);
  if(!job)return [];
  return outputs(job.progress).flatMap(id=>{
    const out=store.one('SELECT id,state,remote,error FROM outbox WHERE id=?',id);
    return out?[out]:[];
  });
}

// The normal sender retains the original UUID and destination. A terminal
// delivery failure gets one minimal owner alert; it never retries business work.
export function syncResultDelivery(store,config){
  if(!identity(config.owner)||config.chatType==='p2p'||!hasProgress(store))return [];
  const alerts=[];
  const candidates=store.all(`WITH progress AS (
      SELECT task,CASE WHEN json_valid(progress) THEN progress ELSE '{}' END AS data
      FROM jobs WHERE progress IS NOT NULL
    )
    SELECT DISTINCT p.task,o.id FROM outbox o
    CROSS JOIN progress p JOIN tasks t ON t.id=p.task
    JOIN json_each(p.data,'$.outputs') output ON output.type='text' AND output.value=o.id
    WHERE o.state='failed' AND t.owner=? AND t.state NOT IN ('paused','cancelled','uncertain')
      AND json_extract(p.data,'$.version')=1 AND json_type(p.data,'$.outputs')='array'
      AND length(output.value) BETWEEN 1 AND 200
      AND NOT (o.receive_id_type='open_id' AND o.chat=?)
      AND NOT EXISTS(SELECT 1 FROM meta WHERE key='result-delivery-alert:'||o.id)
    ORDER BY o.rowid LIMIT 100`,config.owner,config.owner);
  for(const job of candidates){
    const id=job.id;
    const alert=store.tx(()=>{
      const current=store.task(job.task);
      if(current.owner!==config.owner||protectedStates.has(current.state))return null;
      const out=store.one('SELECT id,chat,root,state,receive_id_type FROM outbox WHERE id=?',id);
      if(out?.state!=='failed'||out.receive_id_type==='open_id'&&out.chat===config.owner)return null;
      const key='result-delivery-alert:'+id;
      if(store.one('SELECT value FROM meta WHERE key=?',key))return null;
      const message=store.sendDirect(config.owner,
        `Baymax 结果通知待核对｜${job.task}\n投递会话：${out.chat}\n话题：${out.root||'无话题 ID'}\n消息：${out.id}\n任务结果已保存，但这条消息的投递未确认。无需重跑任务；请检查飞书连接与消息投递状态。`);
      store.run('INSERT INTO meta VALUES(?,?)',key,message);
      return message;
    });
    if(alert)alerts.push(alert);
  }
  return alerts;
}
