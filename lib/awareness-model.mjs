import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConversation,awarenessClassifyInstruction,awarenessAnswerInstruction} from './codex-bridge.mjs';

// These two instructions and the model-visible fields were approved by the
// installer. The caller supplies only independently verified group projections.
export const classifyInstruction=awarenessClassifyInstruction;
export const answerInstruction=awarenessAnswerInstruction;

const plain=x=>!!x&&typeof x==='object'&&!Array.isArray(x)&&Object.getPrototypeOf(x)===Object.prototype;
const exact=(x,keys)=>plain(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const messageId=x=>typeof x==='string'&&/^om_[\w-]{1,150}$/.test(x);
const nullableId=x=>x===null||messageId(x);
const alias=x=>typeof x==='string'&&/^(?:Baymax|P[1-9]\d{0,3})$/.test(x);
const candidateKey=x=>typeof x==='string'&&/^C[1-9]\d{0,2}$/.test(x);
const unique=values=>new Set(values).size===values.length;
const messageFields=['message','sender','senderType','text','created','root','parent','mentions','partial'];

function checkedMessage(m){
  if(!exact(m,messageFields)||!messageId(m.message)||!alias(m.sender)
    ||!['user','app'].includes(m.senderType)||(m.sender==='Baymax'&&m.senderType!=='app')
    ||typeof m.text!=='string'||m.text.length>4000||!Number.isSafeInteger(m.created)||m.created<=0
    ||!nullableId(m.root)||!nullableId(m.parent)||!Array.isArray(m.mentions)||m.mentions.length>16
    ||!m.mentions.every(alias)||!unique(m.mentions)||typeof m.partial!=='boolean')throw Error('群消息公开投影格式无效');
  return {...m,mentions:[...m.mentions]};
}
function checkedMessages(event,items){
  if(!Array.isArray(items)||items.length>32)throw Error('群消息公开片段数量无效');
  const current=checkedMessage(event),recent=items.map(checkedMessage),ids=recent.map(x=>x.message);
  if(!unique(ids)||ids.includes(current.message))throw Error('群消息公开片段重复');
  if(current.text.length+recent.reduce((n,m)=>n+m.text.length,0)>16000)throw Error('群消息公开片段超出限制');
  return {event:current,items:recent};
}
function checkedClassificationInput(input){
  if(!exact(input,['event','recent','candidates','complete'])||typeof input.complete!=='boolean')throw Error('群消息判断输入无效');
  const {event,items:recent}=checkedMessages(input.event,input.recent);
  if(!Array.isArray(input.candidates)||input.candidates.length>8)throw Error('群消息候选数量无效');
  const known=new Set(recent.map(m=>m.message));
  const candidates=input.candidates.map(c=>{
    if(!exact(c,['key','kind','sourceMessages','subject'])||!candidateKey(c.key)||!['public','task'].includes(c.kind)
      ||!Array.isArray(c.sourceMessages)||!c.sourceMessages.length||c.sourceMessages.length>4
      ||!c.sourceMessages.every(id=>known.has(id))||!unique(c.sourceMessages)
      ||!(c.subject===null||typeof c.subject==='string'&&c.subject.length<=200))throw Error('群消息候选来源无效');
    return {...c,sourceMessages:[...c.sourceMessages]};
  });
  if(!unique(candidates.map(c=>c.key)))throw Error('群消息候选重复');
  return {event,recent,candidates,complete:input.complete};
}
function checkedAnswerInput(input){
  if(!exact(input,['event','evidence','complete'])||typeof input.complete!=='boolean')throw Error('群消息公开回答输入无效');
  const {event,items:evidence}=checkedMessages(input.event,input.evidence);
  return {event,evidence,complete:input.complete};
}
function json(text){
  if(typeof text!=='string'||text.length>12000)throw Error('群消息模型输出无效');
  try{return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g,''));}
  catch{throw Error('群消息模型未返回有效 JSON');}
}
function checkedClassification(text,input){
  const output=json(text),keys=['kind','candidates','evidence','replyNeeded'];
  if(!exact(output,keys)||!['ignore','context','followup','new_task','ambiguous'].includes(output.kind)
    ||!Array.isArray(output.candidates)||output.candidates.length>3||!unique(output.candidates)
    ||!Array.isArray(output.evidence)||output.evidence.length>4||!unique(output.evidence)
    ||typeof output.replyNeeded!=='boolean')throw Error('群消息归属输出格式无效');
  const candidates=new Map(input.candidates.map(c=>[c.key,c])),known=new Set([input.event.message,...input.recent.map(m=>m.message)]);
  if(!output.candidates.every(k=>candidates.has(k))||!output.evidence.every(id=>known.has(id)))throw Error('群消息归属输出引用未知来源');
  if(output.kind==='followup'&&output.candidates.length!==1
    ||output.kind==='ambiguous'&&(output.candidates.length<2||!output.replyNeeded)
    ||!['followup','ambiguous'].includes(output.kind)&&output.candidates.length!==0
    ||['ignore','context'].includes(output.kind)&&output.replyNeeded)throw Error('群消息归属与候选不一致');
  if(['followup','ambiguous'].includes(output.kind)&&!output.candidates.every(key=>
    candidates.get(key).sourceMessages.some(id=>output.evidence.includes(id))))throw Error('群消息归属缺少对应来源');
  return {kind:output.kind,candidates:[...output.candidates],evidence:[...output.evidence],replyNeeded:output.replyNeeded};
}
function checkedAnswer(text,input){
  const output=json(text);
  if(!exact(output,['reply','evidence'])||typeof output.reply!=='string'||output.reply.length>4000
    ||!Array.isArray(output.evidence)||output.evidence.length>4||!unique(output.evidence)
    ||!output.evidence.every(id=>input.evidence.some(m=>m.message===id))
    ||(output.reply.trim().length===0)!==(output.evidence.length===0)
    ||/[@＠]|<\/?at\b/i.test(output.reply))throw Error('群消息公开回答输出无效');
  return {reply:output.reply,evidence:[...output.evidence]};
}

async function run(kind,input,config,{signal,runner=runConversation}={}){
  if(typeof runner!=='function'||!plain(config))throw Error('群消息独立分析配置无效');
  signal?.throwIfAborted();
  const project=mkdtempSync(join(tmpdir(),'group-awareness-'));
  try{
    // Deliberately exclude project, session, owner, local prompts and broad
    // environment overrides. runConversation verifies the isolated receipt.
    const {codexBin,codexHome,model}=config;
    const result=await runner({runtime:'codex',project},kind,JSON.stringify(input),{
      config:{codexBin,codexHome,model,timeoutMs:60000},signal});
    signal?.throwIfAborted();
    if(!result?.completed||!Array.isArray(result.clientRequests)||result.clientRequests.length)throw Error('群消息独立分析未正常完成');
    return result.text;
  }finally{rmSync(project,{recursive:true,force:true});}
}

export async function classifyGroupMessage(input,config,options={}){
  const checked=checkedClassificationInput(input);
  return checkedClassification(await run('awareness-classify',checked,config,options),checked);
}
export async function answerGroupMessage(input,config,options={}){
  const checked=checkedAnswerInput(input);
  return checkedAnswer(await run('awareness-answer',checked,config,options),checked);
}
