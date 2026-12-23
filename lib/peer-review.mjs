import {matchesReview,peerPullRequest,subjectOf} from './task-subject.mjs';

// Only declared coordinates constrain this round. Do not confuse an earlier
// review's compare link with the requested base or silently use a newer head.
function matchesRevisions(text,pr){
  const clean=text.replace(/[\x60*]/g,'');
  const labels=/(基线|基准提交|待审(?:提交)?|最新提交|目标提交|\bbase\b|\bhead\b)\s*[:：=]?\s*(?:[\w./-]+@)?([a-f0-9]{7,40})\b/gi;
  for(const [,label,hash] of clean.matchAll(labels)){
    const key=/^(基线|基准提交|base)$/i.test(label)?'base':'head';
    if(!pr[key].startsWith(hash.toLowerCase()))return false;
  }
  const pair=clean.split('\n')[0].match(/\b([a-f0-9]{7,40})\s*(?:→|->|\.\.\.)\s*([a-f0-9]{7,40})\b/i);
  return !pair||pr.base.startsWith(pair[1].toLowerCase())&&pr.head.startsWith(pair[2].toLowerCase());
}

// Ephemeral scope only. Neither the owner task directory nor the stored
// session may be populated from a teammate's request.
export async function resolvePeerReview(event,bound,openTools,taskId){
  const target=peerPullRequest(event.text);
  if(!target){
    const stated=subjectOf(event.text);
    if(stated.status==='none'&&!bound&&taskId)return {subject:'task:'+taskId};
    if(stated.status!=='none'&&stated.subject!==bound&&stated.subject!=='task:'+taskId)
      return {reply:'请在原话题说明要查询的项目内容。其他任务的编号或链接不能用来切换当前任务。'};
    return {};
  }
  if(target.ambiguous||event.contentPartial)return {reply:'请明确本轮要检查的一个 PR，附上完整链接和需要核验的版本。'};
  if(bound&&!matchesReview(event.text,bound))
    return {reply:'这个 PR 与原话题已绑定的任务不一致。请在对应话题或新话题中指定要检查的 PR。'};
  try{
    const tools=await openTools();
    const subject='https://github.com/'+tools.repo+'/pull/'+target.number;
    if(!matchesReview(event.text,subject)||bound&&bound!==subject)
      return {reply:'请求中的仓库与当前授权项目不一致，请核对 PR 链接。'};
    const pr=await tools.call('project_pr',{number:target.number});
    if(!matchesRevisions(event.text,pr))
      return {reply:'指定版本与 PR 当前基线或待审提交不一致，请确认本轮版本。我没有替换为最新提交。'};
    // Keep the verified GitHub remote and immutable revision pair throughout
    // the turn, even if the local checkout or the upstream PR moves.
    const createReviewTools=()=>({async call(name,args){
      if(name==='project_pr'&&args?.number===pr.number&&Object.keys(args).length===1)return pr;
      if(name==='project_compare'&&args?.base===pr.base&&args.head===pr.head
        ||['project_file','project_tree'].includes(name)&&[pr.base,pr.head].includes(args?.commit))
        return tools.call(name,args);
      throw Error('该读取超出本轮已核验的 PR 和提交范围');
    }});
    return {subject,createReviewTools};
  }catch{
    return {reply:'我暂时无法从授权仓库核实这个 PR 和提交。请检查链接、同仓库来源和 GitHub 读取权限后再试。'};
  }
}
