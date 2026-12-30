import {createHash} from 'node:crypto';
import {verifyReassignedLink} from './cross-result-reassignment.mjs';
import {addObservationHold} from './store.mjs';
const identity=x=>typeof x==='string'&&/^ou_[\w-]+$/.test(x);
const message=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const chat=x=>typeof x==='string'&&/^oc_[\w-]+$/.test(x);
const reasons=new Set(['progress','unblocked','decision','sensitive']);
const needsInput=reason=>['decision','sensitive'].includes(reason);
const legacyApproval=/\/(?:confirm|reject)\b|A-[a-f0-9-]{12}/i;
const privateApproval=/(?:私聊|私信).{0,32}(?:确认|批准|审批|授权|同意|决定)|(?:确认|批准|审批|授权|同意|决定).{0,32}(?:私聊|私信)/;
const withoutApproval=text=>text.replace(/\/(?:confirm|reject)\b\s*(?:A-[a-f0-9-]{12})?/gi,'原话题补充信息')
  .replace(/A-[a-f0-9-]{12}/gi,'相关事项');
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean=text=>text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi,'[提及]').replace(/<\/?at\b[^>]*>/gi,'[提及]')
  .replace(/((?:["']?(?:api[_-]?key|access[_-]?token|token|password|secret)["']?)\s*[=:]\s*["']?)[^"'\s,;}]+/gi,'$1[隐藏]').trim();

export class OwnerReports {
  constructor(store,config,confirmations,{ownerMember=async()=>null}={}){
    this.s=store;this.c=config;this.confirmations=confirmations;this.ownerMember=ownerMember;
    this.prepared=new WeakSet();
  }
  normalize(report){
    if(report==null)return null;
    if(!report||typeof report!=='object'||Array.isArray(report)||Object.keys(report).sort().join(',')!=='nextStep,reason,remaining,result'
      ||!reasons.has(report.reason)||!['result','remaining','nextStep'].every(k=>typeof report[k]==='string'&&report[k].trim()&&report[k].length<=2000))throw Error('安装者回报格式无效');
    return {reason:report.reason,result:clean(report.result),remaining:clean(report.remaining),nextStep:clean(report.nextStep)};
  }
  binding(task,input){
    const c=this.c,e=input?.event;
    if(!identity(c.owner)||task.owner!==c.owner||this.s.task(task.id).owner!==c.owner)throw Error('安装者回报身份不匹配');
    if(input?.referenceOnly&&!input.consultationResult)throw Error('公开参考答复不能发起安装者回报');
    if(!e||typeof e.id!=='string'||!e.id||e.id.length>300)throw Error('安装者回报缺少稳定来源');
    const root=input.replyRoot;
    if(!message(root))return {valid:false,root:null};
    const bound=this.s.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,root)
      ||this.s.one('SELECT task FROM task_threads WHERE app=? AND chat=? AND root=?',c.appId,c.chatId,root);
    if(bound?.task!==task.id)return {valid:false,root};
    if(input.approvalNotice){
      const approval=this.s.one("SELECT id FROM owner_confirmations WHERE id=? AND task=? AND root=? AND owner=? AND state='pending' AND mode IN ('native','review')",input.approvalNotice,task.id,root,c.owner);
      return {valid:!!approval,root};
    }
    const result=input.consultationResult;
    if(result){
      const recorded=this.s.one('SELECT sender,body FROM conversation_messages WHERE app=? AND chat=? AND root=? AND id=?',c.appId,c.chatId,root,e.id);
      const participants=!!this.s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_participants'");
      const delivery=this.s.one(`SELECT d.outbox FROM conversation_deliveries d JOIN exchanges x ON x.app=d.app AND x.chat=d.chat AND x.id=d.exchange_id WHERE d.app=? AND d.chat=? AND d.root=? AND d.exchange_id=? AND d.delivery IN ('cross-group','registered') AND d.remote_chat=? AND d.target_root=? AND (d.peer=? ${participants?"OR (d.delivery='registered' AND EXISTS(SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?))":''})`,c.appId,c.chatId,root,result.exchange,result.chat,result.root,result.sender,...(participants?[result.sender]:[]));
      return {valid:e.source==='cross-group-result'&&e.app===c.appId&&e.chat===c.chatId&&e.sourceChat===result.chat
        &&e.id===result.message&&e.sender===result.sender&&message(result.message)&&chat(result.chat)
        &&(!!delivery||verifyReassignedLink(this.s,c,task,input))&&recorded?.sender===result.sender&&recorded.body===result.text,root};
    }
    const human=this.s.one("SELECT id FROM conversation_messages WHERE app=? AND chat=? AND root=? AND sender_type='user' AND id GLOB 'om_*' LIMIT 1",c.appId,c.chatId,root);
    const local=this.s.one('SELECT task FROM local_topics WHERE app=? AND task=? AND root=?',c.appId,task.id,root)
      ||this.s.one("SELECT id FROM jobs WHERE task=? AND json_extract(input,'$.replyRoot')=? AND json_extract(input,'$.event.senderType')='local' AND json_extract(input,'$.event.source') IN ('local-cli','local-terminal') LIMIT 1",task.id,root);
    return {valid:!!(human&&message(human.id))||!!local,root};
  }
  body(report){
    const retired=legacyApproval.test(report.nextStep)||needsInput(report.reason)&&privateApproval.test(report.nextStep);
    const next=retired?(report.reason==='sensitive'?'请在原话题说明具体授权或处理范围。':'请在原话题补充所需信息。'):report.nextStep;
    if(this.c.replyTone==='baymax'){
      const decision=needsInput(report.reason);
      return withoutApproval(report.result)+'\n\n**'+(decision?'这一步等你决定':'还有一点要说明')+'**\n'+
        withoutApproval(report.remaining)+'\n\n**我的建议**\n'+next;
    }
    return `结果：${withoutApproval(report.result)}\n\n剩余条件：${withoutApproval(report.remaining)}\n\n下一步建议：${next}`;
  }
  async channel(binding){
    let channel='private';
    if(binding.valid){
      if(this.c.chatType==='p2p')channel='source-private';
      else if(chat(this.c.chatId))try{if(await this.ownerMember(this.c.chatId,this.c.owner)===true)channel='topic';}catch{}
    }
    return channel;
  }
  async prepare(task,input,report){
    const value=this.normalize(report);if(!value)return null;
    const binding=this.binding(task,input),key='owner-report:'+digest([this.c.appId,this.c.chatId,task.id,input.event.id,value.reason,value]);
    const scope=this.body(value);
    let channel=await this.channel(binding);
    if(input.consultationResult&&verifyReassignedLink(this.s,this.c,task,input)
      &&(!binding.valid||!['topic','source-private'].includes(channel)))
      throw Error('无法核验本人在原任务话题中的身份，已保留纠正回接待办');
    // Missing source/membership proof must not open a second private approval
    // channel or expose the report's private details in a public group.
    if(needsInput(value.reason)&&channel==='private')channel='source-notice';
    const prepared={key,value,binding,channel,scope,task:task.id,event:input.event.id};
    this.prepared.add(prepared);return prepared;
  }
  queue(task,input,report,prepared,keepPhase=null){
    const value=this.normalize(report);if(!value)return null;
    if(!prepared||!this.prepared.has(prepared)||prepared.task!==task.id||prepared.event!==input.event.id
      ||digest(prepared.value)!==digest(value))throw Error('安装者回报缺少已核验的投递方案');
    const binding=this.binding(task,input);
    if(binding.valid!==prepared.binding.valid||binding.root!==prepared.binding.root)throw Error('安装者回报来源已变化');
    const old=this.s.one('SELECT value FROM meta WHERE key=?',prepared.key);
    if(old)return JSON.parse(old.value);
    if(['cancelled','paused','uncertain'].includes(this.s.task(task.id).state))return null;
    const botNotice=input.notice===true&&!input.consultationResult&&input.event?.senderType==='app';
    let body=prepared.scope;
    if(prepared.channel==='source-notice'){
      body=!binding.valid?(botNotice?'无法核验此协作请求与本人原任务的关联。请在原话题提供明确指令。':'无法核验这条结果的原任务关联。请在原话题提供明确指令；当前未恢复或继续执行。')
        :value.reason==='sensitive'?'本任务涉及敏感操作，当前已停止。请在原话题说明处理方式。'
        :'本任务需要补充信息或核对执行条件。请在原话题提供明确指令；当前未继续执行。';
    }else if(!binding.valid){
      const source=input.consultationResult||(input.event?.chatType!=='p2p'?{chat:input.event?.chat,message:input.event?.id}:null);
      const location=source&&chat(source.chat)&&message(source.message)?`\n公开来源：群 ${source.chat}，消息 ${source.message}。`:'';
      body=botNotice
        ?`收到一条机器人发起的协作请求。${location}\n请查看来源话题中的处理结果；如需进一步处理，请在该话题提供明确指令。`
        :`收到一条第三方结果，但无法核验其原任务关联。未恢复或执行原任务。${location}\n请在原任务话题提供明确指令。`;
    }
    if(binding.valid&&needsInput(value.reason)){
      const reassigned=!!input.consultationResult&&verifyReassignedLink(this.s,this.c,task,input);
      this.s.run('UPDATE tasks SET state=? WHERE id=?',value.reason==='sensitive'&&!reassigned?'failed':'waiting',task.id);
      if(value.reason==='sensitive'&&!reassigned)this.s.run("INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",'task:failed-at:'+task.id,String(Date.now()));
      if(reassigned){
        const link=this.s.one('SELECT job FROM cross_result_reassignments WHERE app=? AND source_chat=? AND source_message=?',
          this.c.appId,input.consultationResult.chat,input.event.id);
        if(!link?.job)throw Error('纠正回接缺少本人决策的持久绑定');
        const phase=this.s.one(`SELECT id FROM jobs WHERE task=? AND state='pending'
          AND (kind='execute' OR (kind='conversation' AND json_extract(input,'$.continuationOf') IS NOT NULL)) LIMIT 1`,task.id);
        if(phase)addObservationHold(this.s,task.id,{job:link.job,message:input.event.id,reason:value.reason,root:binding.root,
          app:this.c.appId,chat:this.c.chatId,owner:this.c.owner,createdAt:Date.now()});
      }else this.s.run("UPDATE jobs SET state='cancelled',error='等待原话题补充信息或核对敏感操作，未重放旧指令' WHERE task=? AND state='pending' AND id IS NOT ? AND (kind='execute' OR (kind='conversation' AND json_extract(input,'$.consultationResult') IS NULL))",task.id,value.reason==='decision'?keepPhase:null);
    }
    const out=prepared.channel==='private'?this.s.sendDirect(this.c.owner,body):this.s.send(this.c.chatId,binding.root,body);
    if(prepared.channel!=='source-notice')this.s.run('UPDATE outbox SET owner_report=1 WHERE id=?',out);
    const receipt={outbox:out,confirmation:null,channel:prepared.channel};
    this.s.run('INSERT INTO meta VALUES(?,?)',prepared.key,JSON.stringify(receipt));
    return receipt;
  }
  // Bridge-level A-/confirm reminders are retired. Native executor permission
  // handling belongs to the current execution policy, not report delivery.
  async syncPendingConfirmations(){}
}
