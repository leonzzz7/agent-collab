// Model decisions select only messages already recorded in this exact task.
// Addresses and source quotes always come from the trusted intake ledger.
export function collaborationResults(value,pending,{expected=[],report=null}={}){
  if(value===undefined)return null; // Previously persisted pre-upgrade finals.
  if(value===null)value=[];
  if(!Array.isArray(value)||value.length>16)throw Error('协作事项处理结果格式无效');
  const known=new Map(pending.map(item=>[item.message,item])),seen=new Set();
  const results=value.map(item=>{
    if(!item||Object.keys(item).sort().join(',')!=='disposition,message,reason,reply'
      ||!known.has(item.message)||seen.has(item.message)
      ||!['reply','owner-needed','no-action'].includes(item.disposition)
      ||typeof item.reply!=='string'||item.reply.length>16000
      ||typeof item.reason!=='string'||!item.reason.trim()||item.reason.length>2000)throw Error('协作结果缺少本任务可信来源或重复处置');
    seen.add(item.message);
    if(item.disposition==='reply'&&!item.reply.trim())throw Error('实质协作答复不能为空');
    if(item.disposition==='no-action'&&item.reply.trim())throw Error('无需答复的事项不能同时发送回复');
    if(item.disposition==='owner-needed'&&(!report||!['decision','sensitive'].includes(report.reason)))throw Error('需本人处理的协作事项缺少原话题回报');
    return {...item,source:known.get(item.message)};
  });
  if(expected.some(id=>known.has(id)&&!seen.has(id)))throw Error('仍有本轮待回复协作事项尚未处置，已保留原消息');
  return results;
}

export function queueCollaborationReply(store,config,source,text,presentation){
  if(!text.trim())return null;
  const old=store.one('SELECT id FROM outbox WHERE chat=? AND root=? AND reply_to=? AND reply_peer=?',source.chat,source.root,source.message,source.sender);
  if(old)return old.id;
  const quote=[...source.text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'').replace(/<\/?at\b[^>]*>/gi,'')
    .replace(/@_user_[\w-]+|@_all\b/g,'').replace(/\s+/g,' ').trim()].slice(0,240).join('');
  const out=store.send(source.chat,source.root,text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]'),null,presentation);
  store.addressReply(out,source.message,source.sender,quote);
  return out;
}
