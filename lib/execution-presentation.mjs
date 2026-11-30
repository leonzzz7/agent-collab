// A deliberately lossy, allowlisted projection. Never retain arguments, command
// text, output, file paths, assistant prose or reasoning for message delivery.
const labels={commandExecution:'执行命令',fileChange:'修改文件',mcpToolCall:'调用外部工具',
  dynamicToolCall:'工具调用',webSearch:'检索网页',imageView:'查看图片',imageGeneration:'生成图片',
  collabAgentToolCall:'协作任务',contextCompaction:'压缩上下文'};
const integer=x=>Number.isSafeInteger(x)&&x>=0;
const modelName=x=>typeof x==='string'&&/^[a-zA-Z0-9._\/-]{1,160}$/.test(x)?x:null;
const states=new Set(['inProgress','completed','failed','declined','interrupted']);
const finalStates=new Set(['completed','failed','interrupted','cancelled','timeout','timedOut']);

export function createExecutionPresentation({now=Date.now}={}){
  let threadId=null,turnId=null,model=null,started=null,duration=null,usage=null,
    usageIncomplete=false,stepsIncomplete=false;
  const steps=new Map();
  const api={
    thread(id,actualModel){
      if(threadId!==id){threadId=id;turnId=null;steps.clear();usage=null;started=null;duration=null;stepsIncomplete=false;usageIncomplete=false;}
      model=modelName(actualModel);return api;
    },
    turn(id){
      if(typeof id!=='string'||!id||id===turnId)return api;
      turnId=id;steps.clear();usage=null;duration=null;started=now();stepsIncomplete=false;usageIncomplete=false;
      return api;
    },
    notify(method,p){
      if(!threadId||!turnId||p?.threadId!==threadId||(p.turnId||p.turn?.id)!==turnId)return;
      if(method==='model/rerouted'){
        model=modelName(p.toModel);return;
      }
      if(method==='turn/completed'){
        if(integer(p.turn?.durationMs))duration=p.turn.durationMs;
        return;
      }
      if(method==='thread/tokenUsage/updated'){
        const total=p.tokenUsage?.total;
        if(!total||!['inputTokens','cachedInputTokens','outputTokens','totalTokens'].every(k=>integer(total[k]))){usageIncomplete=true;return;}
        const next=Object.fromEntries(['inputTokens','cachedInputTokens','outputTokens','totalTokens'].map(k=>[k,total[k]]));
        if(integer(total.reasoningOutputTokens))next.reasoningOutputTokens=total.reasoningOutputTokens;
        if(usage&&Object.keys(next).some(k=>integer(usage[k])&&next[k]<usage[k]))usageIncomplete=true;
        usage=next;return;
      }
      if(!['item/started','item/completed'].includes(method))return;
      const item=p.item,label=labels[item?.type];
      if(!label||typeof item.id!=='string'||!item.id||item.id.length>200)return;
      let step=steps.get(item.id);
      if(!step){
        if(steps.size>=50){stepsIncomplete=true;return;}
        step={label,status:'inProgress'};steps.set(item.id,step);
      }
      if(method==='item/started'){
        if(step.started===undefined)step.started=integer(p.startedAtMs)?p.startedAtMs:integer(item.startedAtMs)?item.startedAtMs:now();
        return;
      }
      if(step.started===undefined&&integer(item.startedAtMs))step.started=item.startedAtMs;
      // Missing terminal tool state is not proof of success. Status-less item
      // types only establish that the native item lifecycle has ended.
      const status=states.has(item.status)?item.status:
        ['webSearch','imageView','contextCompaction'].includes(item.type)?'completed':'unknown';
      step.status=method==='item/completed'&&status==='inProgress'?'unknown':status;
      if((item.type==='dynamicToolCall'&&item.success===false)||(item.type==='mcpToolCall'&&item.error)||(item.type==='imageGeneration'&&item.failure))step.status='failed';
      if(item.type==='commandExecution'&&Number.isSafeInteger(item.exitCode)){
        step.exitCode=item.exitCode;
        if(item.exitCode!==0&&step.status==='completed')step.status='failed';
      }
      const completed=integer(p.completedAtMs)?p.completedAtMs:integer(item.completedAtMs)?item.completedAtMs:now();
      if(integer(item.durationMs))step.durationMs=item.durationMs;
      else if(integer(step.started)&&completed>=step.started)step.durationMs=completed-step.started;
    },
    finish(status){
      status=finalStates.has(status)?status:'failed';
      const projected=[...steps.values()].slice(0,20).map(({label,status,durationMs,exitCode})=>({
        label,status:status==='inProgress'?'unknown':status,
        ...(integer(durationMs)?{durationMs}:{}),...(Number.isSafeInteger(exitCode)?{exitCode}:{})
      }));
      return {status,durationMs:duration??(started===null?null:Math.max(0,now()-started)),steps:projected,
        stepCount:steps.size,stepsOmitted:Math.max(0,steps.size-projected.length),stepsIncomplete,
        model,usage:usage?{...usage}:null,usageScope:'thread',usageIncomplete:usageIncomplete||!usage||status!=='completed'};
    }
  };
  return api;
}
