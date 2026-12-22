// Canonical subjects are https://github.com/<owner>/<repo>/pull/<number>,
// https://<tenant>.feishu.cn/{docx,wiki}/<case-sensitive-token>, or task:T-<id>.
// Extraction identifies a stated object; the caller must verify ownership,
// source and unique task bindings before routing or accepting a result.
export function normalizeSubject(value){
  if(typeof value!=='string')return null;
  const task=/^(?:task:)?T-([a-f0-9]{8})$/i.exec(value.trim());
  if(task)return 'task:T-'+task[1].toLowerCase();
  let url;try{url=new URL(value.trim());}catch{return null;}
  if(url.protocol!=='https:'||url.username||url.password||url.port)return null;
  const host=url.hostname.toLowerCase();
  if(host==='github.com'){
    const match=/^\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pull\/([1-9][0-9]*)(?:\/(?:files|commits|checks))?\/?$/i.exec(url.pathname);
    if(!match||['.','..'].includes(match[1])||['.','..'].includes(match[2]))return null;
    return `https://github.com/${match[1].toLowerCase()}/${match[2].toLowerCase()}/pull/${match[3]}`;
  }
  if(!/^(?:[a-z0-9-]+\.)+(?:feishu\.cn|larksuite\.com)$/.test(host))return null;
  const doc=/^\/(docx|wiki)\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname);
  return doc?`https://${host}/${doc[1]}/${doc[2]}`:null;
}

const urls=text=>[...text.matchAll(/https:\/\/[a-zA-Z0-9._~:/?#@!$&'()*+,;=%-]+/gi)]
  .map(match=>normalizeSubject(match[0].replace(/[),.;!?]+$/,''))).filter(Boolean);
const aliases=text=>[...text.matchAll(/\b(?:PR|pull\s+request)\s*#?\s*([1-9][0-9]*)(?![0-9])/gi)].map(match=>match[1]);
const taskIds=text=>[...text.matchAll(/\bT-[a-f0-9]{8}\b/gi)].map(match=>normalizeSubject(match[0]));
const unique=values=>[...new Set(values)];
const number=subject=>/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/([1-9][0-9]*)$/.exec(subject)?.[1];
const hasReference=text=>urls(text).length||aliases(text).length||taskIds(text).length;

function declaration(text){
  // Subsequent prose, comparisons and evidence links cannot replace a title's
  // stated object. Multiple objects within the title remain ambiguous.
  const lines=text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,' ').split('\n').map(line=>line.trim()).filter(Boolean);
  // Platform projections put a standalone mention row before the actual
  // declaration. Keep the first body line (including its prose prefix) as the
  // title rather than mistaking the routing row for the task object.
  while(lines.length>1&&lines[0].length<160&&!hasReference(lines[0])&&/^@[^。？！?!：:，,]*$/.test(lines[0]))lines.shift();
  let first=lines[0]||'';
  if(!hasReference(first)&&first.length<160&&/(?:review|审阅|评审|审查|阅读|检查|协作|结果|任务|修改|Baymax|参与者|^@)/i.test(first)){
    const next=lines[1]||'';
    if(/^[#*_`\s\[]*(?:PR\s*#?\s*[1-9]|pull\s+request|https:\/\/|(?:任务\s*)?T-[a-f0-9]{8})/i.test(next))first=next;
  }
  // A reference introduced after an explicit sentence boundary is evidence,
  // not another task declaration. Do not cut URL punctuation.
  return first.split(/[。！？]/,1)[0];
}

export function subjectOf(text,{knownSubjects=[]}={}){
  if(typeof text!=='string'||!text.trim())return {status:'none',subject:null,candidates:[]};
  const title=declaration(text),explicit=unique([...urls(title),...taskIds(title)]),short=unique(aliases(title));
  if(!explicit.length&&!short.length)return {status:'none',subject:null,candidates:[]};
  const known=unique(knownSubjects.map(normalizeSubject).filter(Boolean)),candidates=[...explicit];
  let unresolved=false;
  for(const id of short){
    const qualified=explicit.filter(subject=>number(subject)===id);
    const matches=qualified.length?qualified:known.filter(subject=>number(subject)===id);
    if(matches.length!==1)unresolved=true;
    candidates.push(...matches);
  }
  const resolved=unique(candidates);
  return !unresolved&&resolved.length===1
    ?{status:'resolved',subject:resolved[0],candidates:resolved}
    :{status:'ambiguous',subject:null,candidates:resolved};
}
