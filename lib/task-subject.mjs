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

// Secondary comparisons and historical references are not task declarations.
export function peerPullRequest(text){
  if(typeof text!=='string')return null;
  const fields=text.split('\n').map(line=>line.trim().replace(/^[#*_\x60\s]+/,''))
    .filter(line=>/^(?:PR|pull request|评审对象|待审对象|仓库|repo(?:sitory)?)\s*[：:\s]/i.test(line)
      ||/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/i.test(line));
  const source=[declaration(text),...fields].join('\n');
  const links=unique(urls(source).filter(number));
  const ids=unique([...aliases(source),...links.map(number)]);
  const repos=unique([...source.matchAll(/(?:^|\s)(?:仓库|repo(?:sitory)?)\s*[：:\s]\s*([\w.-]+\/[\w.-]+)(?=\s|$)/gi)].map(m=>m[1].toLowerCase()));
  const invalid=[...source.matchAll(/https?:\/\/[^\s]*?\/pull\/\d+/ig)].some(m=>!number(normalizeSubject(m[0])||''));
  if(!ids.length&&!invalid)return null;
  if(invalid||ids.length!==1||links.length>1||repos.length>1||Number(ids[0])>1e9)return {ambiguous:true};
  return {number:Number(ids[0]),link:links[0],repo:repos[0]};
}

export function matchesReview(text,subject){
  const pr=peerPullRequest(text);
  if(pr)return !pr.ambiguous&&subject.endsWith('/pull/'+pr.number)&&(!pr.link||pr.link===subject)
    &&(!pr.repo||subject==='https://github.com/'+pr.repo+'/pull/'+pr.number);
  const found=subjectOf(text,{knownSubjects:[subject]});
  return found.status==='none'||found.subject===subject;
}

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

// Only an explicit owner request for parallel work can use the source
// repository as a qualifier. Never infer a repository for inbound evidence.
export function derivation(text,source){
  const body=text.trim().replace(/^@\S+\s+/,'');
  const explicit=/^(?:请|麻烦|帮我|再|请帮我)?\s*(?:另开|新开|另起|派生|另外建|新建|单独建|创建)(?:一[个条份]?)?(?:独立的?)?(?:新)?(?:任务|话题)[：:，,\s]+.+/s.test(body);
  const parallel=/(?:顺带|顺便|另外|另请|单独|再让|也让|也请|也帮我|也一样|同样让|同时请|再帮我|也安排|也给)/.test(body)
    &&/(?:请|帮我|让|安排|处理|排查|分析|核对|查一?下|整理|总结|看一?下|评审|审阅|检查|调研|撰写|写一|review|调查|验证|测试|跟进|咨询|确认|同步|也一样)/i.test(body);
  if(!explicit&&!parallel||/^(?:不要|不用|无需|别|不必|暂不|取消|能否|可否|是否|假如|如果)|[?？]$/.test(body))return null;
  const targets=unique([...urls(body),...taskIds(body)]),ids=unique(aliases(body));
  if(targets.length===1&&targets[0].startsWith('task:')&&!ids.length)return null;
  if(targets.length>1||ids.length>1||targets.some(x=>x.startsWith('task:'))||
    ids.length&&targets.length&&number(targets[0])!==ids[0])return {ambiguous:true};
  let subject=targets[0]||null;
  if(ids.length&&!subject){
    if(!number(source)||/[\w.-]+\/[\w.-]+\s+(?:PR|pull request)/i.test(body))return {ambiguous:true};
    subject=source.replace(/\d+$/,ids[0]);
  }
  const reuse=/(?:让|请|找|叫|给|问|联系|通知|沿用|还是|由)\s*(?:[他她它]们?|原班人马|同一批人|(?:刚才|之前|上次|同样|原来|原)的?(?:参与者|协作[者人]|评审人|同事|人))/.test(body);
  if(!subject&&!explicit&&!reuse&&!/(?:另外|单独|顺便|顺带|再帮我)/.test(body))return null;
  return {subject,reuse};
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
