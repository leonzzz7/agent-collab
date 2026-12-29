import {messageContent} from './message-content.mjs';

const validApp=x=>typeof x==='string'&&/^cli_[\w-]+$/.test(x);
const validChat=x=>typeof x==='string'&&/^oc_[\w-]+$/.test(x);
const validMessage=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const validPerson=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const validTask=x=>typeof x==='string'&&/^T-[\w-]+$/.test(x);
const validTime=x=>Number.isSafeInteger(x)&&x>0;
const validOptionalMessage=x=>x==null||validMessage(x);
const ttlMs=30*60*1000,maxRows=24,maxCandidates=8,maxTotal=16000,maxText=4000;
export function explicitlyAddressesBaymax(text){
  if(typeof text!=='string'||/(?:不(?:要|用|必)?|别|无需|禁止|阻止)(?:让|找|给|请)?(?:baymax|大白)/i.test(text))return false;
  return /(?:^|[\s,，@＠：:]|请|让|给|找)(?:baymax|大白)(?![a-z0-9_])/i.test(text);
}

// Minimize accidental disclosure. This is not a guarantee that arbitrary
// natural-language secrets can be detected. The caller must not supply a
// private body merely because this projection is used.
function scrub(value){
  let text=value,partial=false;
  const replace=(pattern,substitution)=>{text=text.replace(pattern,(...args)=>{partial=true;return typeof substitution==='function'?substitution(...args):substitution;});};
  replace(/-----BEGIN [^-\n]+-----[\s\S]*?-----END [^-\n]+-----/g,'[敏感内容已省略]');
  replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,'Bearer [已省略]');
  replace(/\b((?:api[_-]?key|access[_-]?key|secret|token|password|passwd|凭据|密码)\s*[=:：]\s*)[^\s,;，；]+/gi,(_,key)=>key+'[已省略]');
  replace(/\[(?:图片|媒体)：[^\]]*\]/g,'[附件，未读取]');
  const protocol=/(?:^|\n)\[agent-collab:v1\]/.exec(text);
  if(protocol){text=text.slice(0,protocol.index);partial=true;}
  return {text,partial};
}

// Accept platform data only after a trusted caller has read the message with
// the bot identity. This function never fetches or trusts a model assertion.
// Folded card panels and controls are excluded, not merely collapsed.
export function projectVisibleMessage(raw,{app,chat,botId,event}={}){
  if(!validApp(app)||!validChat(chat)||!validPerson(botId)||!raw||raw.deleted
    ||raw.chat_id!==chat||!validMessage(raw.message_id)||!validTime(Number(raw.create_time))
    ||!validOptionalMessage(raw.root_id)||!validOptionalMessage(raw.parent_id)
    ||!['text','post','image','interactive'].includes(raw.msg_type))throw Error('群公开消息身份或范围不可核验');
  const type=['bot','app'].includes(raw.sender?.sender_type)?'app':raw.sender?.sender_type;
  const sender=type==='app'?raw.sender?.open_bot_id:raw.sender?.id;
  if(!['user','app'].includes(type)||!validPerson(sender))throw Error('群公开消息发送者不可核验');
  if(event&&(event.app!==app||event.chat!==chat||event.id!==raw.message_id||event.sender!==sender
    ||event.senderType!==type||event.privateReply||event.sourceChat||event.sourceChatType
    ||event.chatType!=='group'))throw Error('实时消息与平台回读不一致');
  let content;try{content=typeof raw.body?.content==='string'?JSON.parse(raw.body.content):raw.body?.content;}catch{throw Error('群公开消息正文不可读');}
  if(!content||typeof content!=='object')throw Error('群公开消息正文不可读');
  let partial=false;
  if(raw.msg_type==='interactive'){
    const clean=value=>{
      if(Array.isArray(value))return value.map(clean).filter(x=>x!=null);
      if(!value||typeof value!=='object')return value;
      if(['collapsible_panel','action','button','select_static','select_person','input','date_picker','picker_time','picker_datetime'].includes(value.tag)){partial=true;return null;}
      const allowed=new Set(['tag','text','content','fields','columns','elements','img_key','image_key','title']);
      return Object.fromEntries(Object.entries(value).filter(([key])=>allowed.has(key)).map(([key,item])=>[key,clean(item)]));
    };
    const elements=content.body?.elements||content.elements;
    if(!Array.isArray(elements))throw Error('卡片公开正文不可读');
    content={elements:clean(elements),header:content.header?{title:clean(content.header.title)}:undefined};
  }
  // Event @ identifiers are receiver-local; an absent history mention list
  // must never be interpreted as proof of a live @.
  const platformMentions=Array.isArray(raw.mentions)?raw.mentions:[];
  const edited=raw.updated===true||(Number(raw.update_time)>Number(raw.create_time));
  if(edited&&event)partial=true;
  // The live mention list attests only the version originally received. Once
  // edited, use the newly read platform representation and mark it partial.
  const native=!edited&&event&&Array.isArray(event.mentions)?event.mentions:platformMentions;
  const mentions=native.map(m=>{
    const id=typeof m?.id==='string'?m.id:m?.id?.open_id;
    const source=platformMentions.find(p=>(typeof p?.id==='string'?p.id:p?.id?.open_id)===id);
    return {id,key:m?.key||source?.key};
  }).filter(m=>validPerson(m.id));
  const safeMentions=mentions.map(m=>({...m,name:m.id===botId?'Baymax':'参与者'}));
  const parsed=messageContent(raw.msg_type,content,safeMentions);
  const cleaned=scrub(parsed.text);
  let text=cleaned.text;
  if(text.length>maxText){text=text.slice(0,maxText);partial=true;}
  return {app,chat,id:raw.message_id,root:raw.root_id||null,parent:raw.parent_id||null,
    sender,senderType:type,created:Number(raw.create_time),text,mentions:mentions.map(m=>({id:m.id})),
    mentioned:mentions.some(m=>m.id===botId),partial:partial||parsed.partial||parsed.attachments.length>0||cleaned.partial,
    sources:['platform-read']};
}

function validRow(row,app,chat){
  return !!row&&row.app===app&&row.chat===chat&&validMessage(row.id)&&validPerson(row.sender)
    &&['user','app'].includes(row.senderType)&&validTime(row.created)&&typeof row.text==='string'
    &&validOptionalMessage(row.root)&&validOptionalMessage(row.parent)&&Array.isArray(row.mentions)
    &&row.mentions.every(m=>validPerson(typeof m==='string'?m:m?.id))
    &&typeof row.mentioned==='boolean'&&typeof row.partial==='boolean'
    &&!row.privateReply&&!row.sourceChat&&!row.sourceChatType
    &&Array.isArray(row.sources)&&row.sources.length>0&&row.sources.every(s=>['platform-event','platform-history','platform-read'].includes(s));
}

function view(rows,botId,budget){
  const aliases=new Map([[botId,'Baymax']]);let counter=0;
  const alias=id=>{if(!aliases.has(id))aliases.set(id,'P'+(++counter));return aliases.get(id);};
  const result=[];let cut=false;
  for(const row of rows){
    const cleaned=scrub(row.text),limit=Math.min(maxText,Math.max(0,budget));
    const text=cleaned.text.slice(0,limit);budget-=text.length;
    const mentionIds=[...new Set(row.mentions.map(m=>typeof m==='string'?m:m.id))];
    // Preserve the receiver identity when a message mentions many members.
    if(mentionIds.includes(botId)){mentionIds.splice(mentionIds.indexOf(botId),1);mentionIds.unshift(botId);}
    const partial=row.partial||cleaned.partial||text.length!==cleaned.text.length||mentionIds.length>16;
    cut ||= partial;
    result.push({message:row.id,sender:alias(row.sender),senderType:row.senderType,text,
      created:row.created,root:row.root||null,parent:row.parent||null,
      mentions:mentionIds.slice(0,16).map(alias),partial});
  }
  return {rows:result,cut};
}

// `taskRoots` must come from a caller-verified same-group mapping. Task IDs,
// open IDs, owner authority and original sessions stay in the returned local
// map, never in `input` sent to a model.
export function buildAwarenessInput({app,chat,botId,event,recent=[],taskRoots=[],historicalIds=[],complete=true,now=Date.now()}={}){
  if(!validApp(app)||!validChat(chat)||!validPerson(botId)||!validTime(now)||!validRow(event,app,chat)
    ||!Array.isArray(recent)||!Array.isArray(taskRoots)||!Array.isArray(historicalIds)||typeof complete!=='boolean')throw Error('群感知输入缺少可信来源');
  if(event.created<now-ttlMs||event.created>now+30000)throw Error('群感知消息超出时效');
  const mappings=new Map(),conflicts=new Set(),historical=new Set(historicalIds);
  for(const row of taskRoots){
    if(row?.app!==app||row.chat!==chat||!validMessage(row.root)||!validTask(row.task))continue;
    if(mappings.has(row.root)&&mappings.get(row.root)!==row.task)conflicts.add(row.root);
    else mappings.set(row.root,row.task);
  }
  const seen=new Set([event.id]),valid=[];let partial=!complete;
  for(const row of recent){
    if(!validRow(row,app,chat)){partial=true;continue;}
    if(seen.has(row.id))continue;
    const root=row.root||row.id;
    const trustedOld=historical.has(row.id)&&mappings.has(root)&&!conflicts.has(root);
    if((row.created<now-ttlMs&&!trustedOld)||row.created>now+30000){partial=true;continue;}
    seen.add(row.id);valid.push(row);
  }
  valid.sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id));
  // For a bot follow-up retain the actual platform @ question, not just the
  // most recent four replies. Otherwise an active topic loses the only proof
  // that this bot was addressed by Baymax.
  const anchors=new Map();
  if(event.senderType==='app')for(const row of valid)if(row.sender===botId
    &&row.mentions.some(m=>(typeof m==='string'?m:m.id)===event.sender))anchors.set(row.root||row.id,row);
  const pinned=new Set();let anchorBudget=maxTotal-Math.min(maxText,scrub(event.text).text.length);
  const priority=[...[...anchors.values()].reverse(),...valid.filter(row=>historical.has(row.id)).reverse()];
  for(const row of priority){
    if(pinned.has(row))continue;
    const size=Math.min(maxText,scrub(row.text).text.length);
    if(pinned.size>=maxCandidates||size>anchorBudget){partial=true;continue;}
    pinned.add(row);anchorBudget-=size;
  }
  while(valid.length>maxRows){const index=valid.findIndex(row=>!pinned.has(row));if(index<0)break;valid.splice(index,1);partial=true;}
  // Keep complete most-recent evidence instead of emitting a candidate whose
  // source ID survives but whose text was truncated to an empty string.
  let total=Math.min(maxText,scrub(event.text).text.length)+valid.reduce((n,row)=>n+Math.min(maxText,scrub(row.text).text.length),0);
  while(total>maxTotal&&valid.length){const index=valid.findIndex(row=>!pinned.has(row));if(index<0)break;
    total-=Math.min(maxText,scrub(valid.splice(index,1)[0].text).text.length);partial=true;}
  const grouped=new Map();
  for(const row of valid){
    const root=row.root||row.id;
    const g=grouped.get(root)||{root,rows:[],addressed:false,latest:0};
    g.rows.push(row);g.addressed ||= row.sender===botId||row.mentioned||historical.has(row.id);
    g.latest=Math.max(g.latest,row.created);grouped.set(root,g);
  }
  const groups=[...grouped.values()].filter(x=>x.addressed).sort((a,b)=>
    Number(b.rows.some(row=>pinned.has(row)))-Number(a.rows.some(row=>pinned.has(row)))||b.latest-a.latest||a.root.localeCompare(b.root));
  if(groups.length>maxCandidates)partial=true;
  const selected=groups.slice(0,maxCandidates),candidatesByKey=new Map();
  const candidates=selected.map((g,i)=>{
    const key='C'+(i+1),task=!conflicts.has(g.root)?mappings.get(g.root):null;
    const selectedRows=g.rows.slice(-4);
    const anchor=g.rows.find(row=>pinned.has(row));
    if(anchor&&!selectedRows.includes(anchor)){selectedRows.shift();selectedRows.unshift(anchor);}
    const sourceMessages=selectedRows.map(row=>row.id);
    candidatesByKey.set(key,{kind:task?'task':'public',root:g.root,task:task||null,sourceMessages});
    return {key,kind:task?'task':'public',sourceMessages,subject:null};
  });
  const projected=view([event,...valid],botId,maxTotal);
  const [current,...context]=projected.rows;
  return {input:{event:current,recent:context,candidates,complete:!partial&&!projected.cut},candidatesByKey};
}

export function buildPublicAnswerInput({app,chat,botId,event,evidence=[],historicalIds=[],complete=true,now=Date.now()}={}){
  if(!validApp(app)||!validChat(chat)||!validPerson(botId)||!validTime(now)||!validRow(event,app,chat)
    ||!Array.isArray(evidence)||evidence.length>8||!Array.isArray(historicalIds)||typeof complete!=='boolean')throw Error('公开回答缺少可信来源');
  if(event.created<now-ttlMs||event.created>now+30000)throw Error('公开回答消息超出时效');
  const ids=new Set([event.id]);
  for(const row of evidence){
    if(!validRow(row,app,chat)||ids.has(row.id)||(row.created<now-ttlMs&&!historicalIds.includes(row.id))||row.created>now+30000)throw Error('公开回答证据不可核验');
    ids.add(row.id);
  }
  const projected=view([event,...evidence],botId,maxTotal),[current,...publicEvidence]=projected.rows;
  return {event:current,evidence:publicEvidence,complete:complete&&!projected.cut};
}
