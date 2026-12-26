import {plainText} from './plain-text.mjs';
import {subjectOf,peerPullRequest} from './task-subject.mjs';
import {decode} from './conversations.mjs';

// Presentation only: outbox bodies and the collaboration wire format stay intact.
export function replyMessage(body,presentation=null,{mention=null,quote=null,recipients=null,protocolPeer=null,legacyFallback=false}={}) {
  if(mention!==null&&(typeof mention!=='string'||!/^ou_[\w-]+$/.test(mention)))throw Error('回复提及目标无效');
  if(recipients!==null&&(!Array.isArray(recipients)||!recipients.length||recipients.length>8
    ||new Set(recipients).size!==recipients.length||!recipients.every(id=>typeof id==='string'&&/^ou_[\w-]+$/.test(id))||mention||quote))throw Error('协作参与者无效');
  if(quote!==null&&(!mention||typeof quote.id!=='string'||!/^om_[\w-]+$/.test(quote.id)
    ||typeof quote.text!=='string'||[...quote.text].length>240))throw Error('回复引用来源无效');
  // Only transport-validated platform identity may become a native mention.
  // Existing wire and notification bodies keep their original representation.
  const wire=body.includes('\n[agent-collab:v1]');
  let protocol=null;
  if(protocolPeer!==null){
    const parsed=decode(body),prefix=`<at user_id="${protocolPeer}">协作对象</at>\n`;
    if(typeof protocolPeer!=='string'||!/^ou_[\w-]+$/.test(protocolPeer)||!body.startsWith(prefix)||!parsed.envelope
      ||parsed.envelope.to!==protocolPeer||mention||quote||recipients||legacyFallback)throw Error('协议卡片来源或目标无效');
    const index=body.lastIndexOf('\n[agent-collab:v1]');
    protocol={body:body.slice(prefix.length,index),tail:body.slice(index)};
  }
  let registeredBody=null;
  if(recipients){
    const prefix=recipients.map(peer=>`<at user_id="${peer}">协作参与者</at>`).join(' ')+'\n';
    if(wire||!body.startsWith(prefix))throw Error('协作参与者与正文不一致');
    registeredBody=body.slice(prefix.length);
    if(!registeredBody.trim()||/<\/?at\b/i.test(registeredBody))throw Error('协作正文含未经核验的提及');
  }
  if(mention&&!wire)body=body.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]').replace(/<\/?at\b[^>]*>/gi,'[提及]');
  const excerpt=quote?.text.replace(/\s+/g,' ').trim();
  const reference=quote?`引用原消息（${quote.id}）\n${excerpt||'原消息无可用文字摘要'}`:'';
  const visible=legacyFallback?body:plainText(body);
  const text={msg_type:'text',content:JSON.stringify({text:mention&&!wire?`<at user_id="${mention}">协作对象</at>\n${reference?reference.replace(/</g,'＜').replace(/>/g,'＞')+'\n\n':''}${visible}`:visible})};
  // Protocol peers depend on plain text and native mentions. Never change those
  // payloads, including malformed protocol tails that need explicit diagnosis.
  if(!body.trim()||wire&&!protocol||(!recipients&&!protocol&&/<at\b/i.test(body)))return text;
  let main;
  if(protocol){
    const label=collaborationLabel(protocol.body);
    main=(label?cardMarkdown(label)+'\n':'')+`<at id=${protocolPeer}></at>\n`+cardMarkdown(protocol.body);
  }else if(recipients){
    const subject=subjectOf(registeredBody),pr=peerPullRequest(registeredBody);
    const samePr=pr&&!pr.ambiguous&&subject.status==='resolved'&&subject.subject.endsWith('/pull/'+pr.number)
      &&(!pr.link||pr.link===subject.subject);
    const label=subject.status==='resolved'?(samePr?`PR #${pr.number} · ${subject.subject}`:subject.subject):'';
    const tags=recipients.map(id=>`<at id=${id}></at>`).join(' ');
    main=(label?cardMarkdown(label)+'\n':'')+tags+'\n'+cardMarkdown(registeredBody);
  }else main=(mention?`<at id=${mention}></at>\n`:'')
    +(quote?`\n> 引用原消息（${quote.id}）\n> ${quoteMarkdown(excerpt||'原消息无可用文字摘要')}\n\n`:'')+cardMarkdown(body);
  const card={schema:'2.0',config:{update_multi:true,width_mode:'default'},
    header:{title:{tag:'plain_text',content:'Baymax'},template:'turquoise',
      icon:{tag:'standard_icon',token:'ai-common_colorful'}},
    body:{direction:'vertical',padding:'12px 12px 20px 12px',elements:[
      {tag:'markdown',content:main}
    ]}};
  if(!protocol&&presentation&&typeof presentation==='object')card.body.elements.push(...presentationPanels(presentation));
  if(protocol)card.body.elements.push(panel('协作关联信息',protocol.tail));
  // Leave room below Feishu's 30 KB limit; retain the complete original text
  // rather than truncate a long result or retry an uncertain send as another type.
  // Count all visible text, including collapsed panels and their headings. Drop
  // optional diagnostics before sacrificing any part of the actual reply.
  if(!fits(card))card.body.elements.splice(1,card.body.elements.length-(protocol?2:1));
  return fits(card)?{msg_type:'interactive',content:JSON.stringify(card)}:text;
}

function collaborationLabel(body){
  const subject=subjectOf(body),pr=peerPullRequest(body);
  const samePr=pr&&!pr.ambiguous&&subject.status==='resolved'&&subject.subject.endsWith('/pull/'+pr.number)
    &&(!pr.link||pr.link===subject.subject);
  if(subject.status==='resolved')return samePr?`PR #${pr.number} · ${subject.subject}`:subject.subject;
  if(subject.status==='ambiguous'&&!subject.candidates.length&&pr&&!pr.ambiguous)return `PR #${pr.number}`;
  return '';
}

function quoteMarkdown(text){
  // Platform excerpts are external text, never executable card syntax. Escape
  // every Markdown/HTML delimiter so quotation cannot create an extra mention.
  return [...text].map(c=>'&<>\\`*_~[]()!#|'.includes(c)?`&#${c.codePointAt(0)};`:c).join('');
}

const stepLabels=new Set(['执行命令','修改文件','调用外部工具','检索网页','查看图片','生成图片','协作任务','压缩上下文','工具调用']);
const turnStatuses={completed:'本轮结束',failed:'本轮失败',cancelled:'本轮已取消',timeout:'本轮超时'};
const stepStatuses={inProgress:'未结束',completed:'已结束',failed:'失败',declined:'未获批准',interrupted:'已中断',unknown:'结果未上报'};
const natural=n=>Number.isSafeInteger(n)&&n>=0;
const number=n=>n.toLocaleString('en-US');
const duration=ms=>typeof ms==='number'&&Number.isFinite(ms)&&ms>=0?`${Math.round(ms/100)/10} 秒`:'耗时未上报';
const plain=content=>({tag:'div',text:{tag:'plain_text',content}});
const panel=(title,content)=>({tag:'collapsible_panel',expanded:false,
  header:{title:{tag:'plain_text',content:title}},elements:[plain(content)]});

function presentationPanels(p){
  const source=Array.isArray(p.steps)?p.steps:[],steps=source.slice(0,40);
  const count=natural(p.stepCount)?Math.max(p.stepCount,source.length):source.length;
  const omitted=(natural(p.stepsOmitted)?p.stepsOmitted:0)+source.length-steps.length;
  const status=Object.hasOwn(turnStatuses,p.status)?turnStatuses[p.status]:'本轮状态未上报';
  const lines=steps.map((s,i)=>{
    const label=stepLabels.has(s?.label)?s.label:'工具调用';
    const state=Object.hasOwn(stepStatuses,s?.status)?stepStatuses[s.status]:stepStatuses.unknown;
    const exit=Number.isSafeInteger(s?.exitCode)?` · 退出码 ${s.exitCode}`:'';
    return `${i+1}. ${label} · ${state} · ${duration(s?.durationMs)}${exit}`;
  });
  const process=[`${status} · 已记录 ${number(count)} 步 · ${duration(p.durationMs)}`,
    ...lines,steps.length?'':'本轮未记录工具步骤',omitted?`另有 ${number(omitted)} 步未展示`:'',
    p.stepsIncomplete?'达到记录上限，可能还有未记录步骤。':'',
    '仅展示执行器上报的步骤摘要。'].filter(Boolean).join('\n');
  const model=typeof p.model==='string'&&/^[a-zA-Z0-9_.:/-]{1,100}$/.test(p.model)?p.model:'模型未上报';
  const u=p.usage,hasUsage=p.usageScope==='thread'&&u&&['inputTokens','cachedInputTokens','outputTokens','totalTokens'].every(k=>natural(u[k]));
  const usageTitle=hasUsage?`${model} · 输入 ${number(u.inputTokens)} · 输出 ${number(u.outputTokens)}（会话累计）`:`${model} · 用量未上报`;
  const usage=hasUsage?[
    `本轮模型：${model}`,'本会话累计（执行器上报）',
    `输入：${number(u.inputTokens)}`,`缓存读取：${number(u.cachedInputTokens)}（已包含在输入中）`,
    `输出：${number(u.outputTokens)}`,`总计：${number(u.totalTokens)}`,
    natural(u.reasoningOutputTokens)?`推理输出：${number(u.reasoningOutputTokens)}（已包含在输出中）`:'',
    p.usageIncomplete?'执行器用量上报不完整；以上仅包含已上报部分。':'',
    '不等同于本轮用量、上下文占用或订阅额度；未上报的消耗不推算。'
  ].filter(Boolean).join('\n'):`模型：${model}\n执行器未上报本轮更新后的会话累计用量，未使用旧值或估算。`;
  return [panel(`执行过程 · ${status} · 已记录 ${number(count)} 步 · ${duration(p.durationMs)}`,process),panel(usageTitle,usage)];
}

function fits(card){
  let characters=0,nodes=0;
  const count=value=>{
    if(!value||typeof value!=='object')return;
    if(Array.isArray(value)){for(const child of value)count(child);return;}
    if(['plain_text','markdown','lark_md'].includes(value.tag)&&typeof value.content==='string')characters+=value.content.length+1;
    if(value.tag)nodes++;
    for(const child of Object.values(value))if(child&&typeof child==='object')count(child);
  };
  count(card);
  return characters<=20001&&nodes<=200&&Buffer.byteLength(JSON.stringify(card),'utf8')<=28000;
}

function cardMarkdown(text){
  // Keep code spans/fences verbatim. Outside code, model text may format Markdown
  // but cannot introduce native card tags or image-resource rendering.
  const escape=part=>part
    .replace(/&(?=(?:#\d+|#x[\da-f]+|[a-z]+);)/gi,'&amp;')
    .replace(/</g,'&lt;')
    .replace(/!\[/g,'&#33;[');
  const parts=[];let start=0;
  for(const code of text.matchAll(/(`+)[\s\S]*?\1|(~{3,})[\s\S]*?\2/g)){
    parts.push(escape(text.slice(start,code.index)),code[0]);start=code.index+code[0].length;
  }
  return parts.join('')+escape(text.slice(start));
}
