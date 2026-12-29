import {createHash} from 'node:crypto';
import {AwarenessQueue} from './awareness-queue.mjs';
import {projectVisibleMessage,buildAwarenessInput,buildPublicAnswerInput,explicitlyAddressesBaymax} from './awareness-input.mjs';
import {classifyGroupMessage,answerGroupMessage} from './awareness-model.mjs';
import {GroupAwarenessBuffer} from './group-awareness-buffer.mjs';
import {subjectOf} from './task-subject.mjs';

export const awarenessFingerprint=(raw,row)=>createHash('sha256').update(JSON.stringify({id:row.id,chat:row.chat,sender:row.sender,
  senderType:row.senderType,created:row.created,root:row.root,parent:row.parent,text:row.text,
  mentions:row.mentions,partial:row.partial,updated:raw.update_time||null,edited:raw.updated||false})).digest('hex');
const fingerprint=awarenessFingerprint;
const changed=message=>Object.assign(Error(message),{code:'AWARENESS_SOURCE_CHANGED'});
const sourceEvent=job=>{
  const event={app:job.app,chat:job.chat,id:job.message,sender:job.sender,senderType:job.sender_type,chatType:'group',source:job.source};
  if(job.source==='platform-event'){
    let mentions;try{mentions=JSON.parse(job.mentions||'[]');}catch{throw Error('实时提及记录无效');}
    if(!Array.isArray(mentions)||!mentions.every(id=>/^ou_[\w-]+$/.test(id))||mentions.length>16)throw Error('实时提及记录无效');
    event.mentions=mentions.map(id=>({id}));event.mentioned=job.mentioned===1;
  }
  return event;
};
const directName=explicitlyAddressesBaymax;
const id=x=>typeof x==='string'&&/^om_[\w-]+$/.test(x);
const ownMention=(row,bot,peer)=>row.sender===bot&&row.mentions.some(m=>(typeof m==='string'?m:m.id)===peer);

// A group-local intake only. Public text lives in memory and is re-read before
// any decision or delivery. All side effects are committed by the queue/outbox.
export class AwarenessService {
  constructor(store,transport,config,{classify=classifyGroupMessage,answer=answerGroupMessage,
    admitObservation,onNewTask,clock=Date.now,queue}={}){
    Object.assign(this,{store,transport,config,classify,answer,admitObservation,onNewTask,clock});
    this.queue=queue||new AwarenessQueue(store,config,{clock});this.buffer=new GroupAwarenessBuffer({clock});
    this.controller=new AbortController();this.busy=false;
  }
  stop(){this.controller.abort();this.buffer.stop();}
  receive(event,source){
    // Native @ and known topics continue through the ordinary router. Never
    // duplicate a task that an earlier route has already recorded.
    if(!event||!event.app||!event.id)return {accepted:false,reason:'ineligible'};
    if(event?.mentioned||this.store.one('SELECT id FROM messages WHERE app=? AND id=?',event?.app,event?.id)
      ||this.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',event?.app,event?.id))return {accepted:false,reason:'already-routed'};
    for(const key of [event?.root,event?.parent,event?.thread].filter(Boolean)){
      if(this.store.one('SELECT task FROM conversations WHERE app=? AND chat=? AND root=?',event.app,event.chat,key)
        ||this.store.one('SELECT task FROM task_threads WHERE app=? AND chat=? AND root=?',event.app,event.chat,key)
        ||this.store.one('SELECT id FROM conversation_messages WHERE app=? AND chat=? AND id=?',event.app,event.chat,key))return {accepted:false,reason:'already-routed'};
    }
    return this.queue.enqueue(event,source);
  }
  pending(){
    if(this.controller.signal.aborted||this.busy)return false;
    this.queue.sweep();
    const now=this.clock();return !!this.store.one(`SELECT 1 FROM awareness_intake WHERE app=? AND chat=? AND created>=? AND
      ((state='pending' AND retry_at<=?) OR (state='processing' AND lease_until<=?)) LIMIT 1`,
      this.config.appId,this.config.chatId,now-this.queue.ttlMs,now,now)
      ||!!this.store.one(`SELECT 1 FROM awareness_observation_pending WHERE app=? AND chat=? AND created>=? AND
        ((state='pending' AND retry_at<=?) OR (state='processing' AND lease_until<=?)) LIMIT 1`,
        this.config.appId,this.config.chatId,now-this.queue.ttlMs,now,now);
  }
  async read(message,event){
    let raw;
    try{raw=await this.transport.getMessage(message);}
    catch(error){
      if(error?.code==='MESSAGE_DELETED')this.buffer.remove({app:this.config.appId,chat:this.config.chatId,id:message,verifiedDeleted:true});
      if(error?.code==='MESSAGE_DELETED')error.awarenessMessage=message;
      throw error;
    }
    const row=projectVisibleMessage(raw,{app:this.config.appId,chat:this.config.chatId,botId:this.config.botId,event});
    if(row.id!==message)throw Error('群消息来源不匹配');
    return {raw,row,hash:fingerprint(raw,row)};
  }
  registeredHistorical(row){
    const c=this.config,root=row.root||row.id;
    return !!this.store.one(`SELECT 1 FROM conversations v JOIN tasks t ON t.id=v.task
      WHERE v.app=? AND v.chat=? AND v.root=? AND t.owner=? AND t.project=? AND t.runtime=?
        AND t.state IN ('ready','done') AND t.session IS NOT NULL AND t.session<>'' LIMIT 1`,
      c.appId,c.chatId,root,c.owner,c.project,c.runtime);
  }
  async recent(current){
    const c=this.config,now=this.clock(),rows=[],hashes=new Map(),seen=new Set([current.row.id]),historicalIds=[],boundRoots=[];let complete=true,oldReads=0;
    const history=await this.transport.history(c.chatId,{start:Math.floor((now-this.queue.ttlMs)/1000),limit:50});
    if(!history||!Array.isArray(history.items))throw Error('群历史不可读');
    if(history.hasMore!==false)complete=false;
    const threads=[];
    const add=async item=>{
      if(!id(item?.message_id)||seen.has(item.message_id)||item.deleted)return;
      let raw=item;
      if(raw.chat_id!==c.chatId||(['app','bot'].includes(raw.sender?.sender_type)&&!raw.sender?.open_bot_id))raw=await this.transport.getMessage(item.message_id);
      if(raw.message_id!==item.message_id)throw Error('群消息回读不匹配');
      const row=projectVisibleMessage(raw,{app:c.appId,chat:c.chatId,botId:c.botId});
      if(row.created<(c.since||0)||row.created<now-this.queue.ttlMs||row.created>now+30000)return;
      rows.push(row);hashes.set(row.id,fingerprint(raw,row));seen.add(row.id);
      this.buffer.put({...row,chatType:'group',contentPartial:row.partial}, {source:'platform-history',publicText:row.text});
      if(raw.thread_id&&(row.sender===c.botId||row.mentioned)&&threads.length<3)threads.push(raw.thread_id);
    };
    for(const item of history.items)try{await add(item);}catch{complete=false;}
    // Chat history can omit thread replies, including a prior answer. Read a
    // bounded set of relevant threads, never treating a missing page as full.
    for(const thread of [...new Set(threads)]){
      try{
        const r=await this.transport.client.im.message.list({params:{container_id_type:'thread',container_id:thread,
          page_size:20,sort_type:'ByCreateTimeDesc',card_msg_content_type:'user_card_content',with_sender_name:true}});
        if(r.code!==0||!Array.isArray(r.data?.items)||typeof r.data.has_more!=='boolean')throw Error();
        if(r.data.has_more)complete=false;
        for(const item of r.data.items)try{await add(item);}catch{complete=false;}
      }catch{complete=false;}
    }
    // A bounded in-memory buffer can supply recent public messages omitted by
    // paginated history. Re-read each extra source before exposing it.
    const cached=this.buffer.snapshot({app:c.appId,chat:c.chatId,before:now+30000,after:Math.max(0,now-this.queue.ttlMs)}).slice(-24);
    for(const item of cached){
      if(seen.has(item.id))continue;
      try{
        const checked=await this.read(item.id);
        if(checked.row.created<(c.since||0))continue;
        rows.push(checked.row);hashes.set(item.id,checked.hash);seen.add(item.id);
      }catch{complete=false;}
    }
    // Only exact roots already bound to this app, group, owner and project
    // can supply old context. Read the platform copy, not stored task text;
    // never place old bodies in the short-lived recent-message buffer.
    const hasParticipants=!!this.store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_participants'");
    const participants=hasParticipants?`OR (d.delivery='registered' AND EXISTS
      (SELECT 1 FROM conversation_participants p WHERE p.outbox=d.outbox AND p.peer=?))`:'';
    const deliveries=this.store.all(`SELECT DISTINCT v.root,v.task,d.remote FROM conversation_deliveries d
      JOIN conversations v ON v.app=d.app AND v.chat=d.chat AND v.root=d.root
      JOIN tasks t ON t.id=v.task JOIN outbox o ON o.id=d.outbox AND o.state='sent' AND o.remote=d.remote
      WHERE v.app=? AND v.chat=? AND o.chat=? AND t.owner=? AND t.project=? AND t.runtime=?
        AND t.state IN ('ready','done') AND t.session IS NOT NULL AND t.session<>''
        AND ((d.delivery='topic' AND d.peer=?) ${participants})
      ORDER BY d.rowid DESC LIMIT 7`,c.appId,c.chatId,c.chatId,c.owner,c.project,c.runtime,current.row.sender,
      ...(hasParticipants?[current.row.sender]:[]));
    if(deliveries.length>3)complete=false;
    for(const item of deliveries.slice(0,3)){
      if(!id(item.root)||!id(item.remote)||seen.has(item.remote))continue;
      try{
        oldReads++;
        const checked=await this.read(item.remote),row=checked.row;
        if((row.root||row.id)!==item.root||row.sender!==c.botId||row.created<(c.since||0)
          ||row.created>=now-this.queue.ttlMs||row.created>now+30000||!this.registeredHistorical(row))continue;
        rows.push(row);hashes.set(row.id,checked.hash);seen.add(row.id);historicalIds.push(row.id);
        boundRoots.push({app:c.appId,chat:c.chatId,root:item.root,task:item.task});
      }catch{complete=false;}
    }
    const roots=this.store.all(`SELECT DISTINCT v.root,v.task FROM conversations v JOIN tasks t ON t.id=v.task
      WHERE v.app=? AND v.chat=? AND t.owner=? AND t.project=? AND t.runtime=?
        AND t.state IN ('ready','done') AND t.session IS NOT NULL AND t.session<>''
      ORDER BY v.rowid DESC LIMIT 7`,c.appId,c.chatId,c.owner,c.project,c.runtime);
    // Prioritize explicit, uniquely resolvable objects even when their task is
    // older than the bounded recent-directory scan. Multiple same-object
    // tasks stay separate candidates and are never resolved by recency.
    let matches=[],subjectAmbiguous=false,declaredSubject=null;
    if(subjectOf(current.row.text).status!=='none'){
      const directory=this.store.all(`SELECT v.root,v.task,json_extract(m.value,'$.subject') subject
        FROM conversations v JOIN tasks t ON t.id=v.task JOIN meta m ON m.key='task-subject:'||t.id
        WHERE v.app=? AND v.chat=? AND t.owner=? AND t.project=? AND t.runtime=?
          AND t.state IN ('ready','done') AND t.session IS NOT NULL AND t.session<>'' AND json_valid(m.value)
        ORDER BY v.rowid DESC`,c.appId,c.chatId,c.owner,c.project,c.runtime);
      const subject=subjectOf(current.row.text,{knownSubjects:directory.map(row=>row.subject).filter(Boolean)});
      declaredSubject=subject.status==='resolved'?subject.subject:null;
      const candidates=subject.status==='resolved'?[subject.subject]:subject.candidates;
      matches=directory.filter(row=>candidates.includes(row.subject)||candidates.includes('task:'+row.task));
      subjectAmbiguous=subject.status==='ambiguous'||new Set(matches.map(row=>row.task)).size>1;
    }
    const budget=Math.max(0,6-oldReads);
    if(matches.length>budget||roots.length>budget)complete=false;
    const selected=matches.slice(0,budget),selectedIds=new Set(selected.map(row=>row.root));
    const fallback=roots.filter(row=>!selectedIds.has(row.root)).slice(0,Math.max(0,budget-selected.length));
    for(const item of selected)boundRoots.push({app:c.appId,chat:c.chatId,root:item.root,task:item.task});
    for(const item of [...fallback,...selected]){
      if(!id(item.root)||seen.has(item.root))continue;
      try{
        const checked=await this.read(item.root),row=checked.row;
        if(row.id!==item.root||row.root&&row.root!==item.root||row.created<(c.since||0)
          ||row.created>=now-this.queue.ttlMs||row.created>now+30000||!this.registeredHistorical(row))continue;
        rows.push(row);hashes.set(row.id,checked.hash);seen.add(row.id);historicalIds.push(row.id);
        boundRoots.push({app:c.appId,chat:c.chatId,root:item.root,task:item.task});
      }catch{complete=false;}
    }
    return {rows,hashes,complete,historicalIds,boundRoots,subjectAmbiguous,declaredSubject};
  }
  async process(){
    if(!this.pending())return;this.busy=true;let job;
    try{
      job=this.queue.claim();if(!job){await this.retryObservation();return;}
      const {signal}=this.controller;signal.throwIfAborted();
      const event=sourceEvent(job);
      if(this.store.one('SELECT id FROM messages WHERE app=? AND id=?',job.app,job.message)
        ||this.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',job.app,job.message)){
        this.queue.finish(job.message,{token:job.claim_token});return;
      }
      const current=await this.read(job.message,event);
      if(current.row.created!==job.created)throw Error('群消息时间不一致');
      this.buffer.put({...current.row,chatType:'group',contentPartial:current.row.partial}, {source:job.source,publicText:current.row.text});
      let decision=job.decision?JSON.parse(job.decision):null;
      if(!decision){
        const recent=await this.recent(current);signal.throwIfAborted();
        const taskRoots=this.store.all('SELECT app,chat,root,task FROM conversations WHERE app=? AND chat=? ORDER BY rowid DESC LIMIT 100',this.config.appId,this.config.chatId);
        taskRoots.push(...recent.boundRoots);
        const built=buildAwarenessInput({app:this.config.appId,chat:this.config.chatId,botId:this.config.botId,
          event:current.row,recent:recent.rows,taskRoots,historicalIds:recent.historicalIds,complete:recent.complete,now:this.clock()});
        if(!built.input.candidates.length&&!current.row.mentioned&&!directName(current.row.text)){
          this.queue.finish(job.message,{token:job.claim_token});return;
        }
        const output=await this.classify(built.input,this.config,{signal});signal.throwIfAborted();
        const candidates=new Map(built.input.candidates.map(x=>[x.key,x]));
        const known=new Set([built.input.event.message,...built.input.recent.map(x=>x.message)]);
        if(!output||!['ignore','context','followup','new_task','ambiguous'].includes(output.kind)
          ||typeof output.replyNeeded!=='boolean'||!Array.isArray(output.candidates)||!Array.isArray(output.evidence)
          ||output.candidates.length>3||output.evidence.length>4||new Set(output.candidates).size!==output.candidates.length
          ||new Set(output.evidence).size!==output.evidence.length||!output.evidence.every(x=>known.has(x))
          ||!output.candidates.every(x=>candidates.has(x))
          ||(output.kind==='followup'?output.candidates.length!==1:output.kind==='ambiguous'?(output.candidates.length<2||!output.replyNeeded):output.candidates.length!==0)
          ||(['ignore','context'].includes(output.kind)&&output.replyNeeded)
          ||(['followup','ambiguous'].includes(output.kind)&&!output.candidates.every(key=>candidates.get(key).sourceMessages.some(x=>output.evidence.includes(x)))))throw Error('群消息分类不可核验');
        const selected=output.kind==='followup'?built.candidatesByKey.get(output.candidates[0]):null;
        if(output.kind==='followup'&&!selected)throw Error('群消息候选已失效');
        if(['followup','ambiguous'].includes(output.kind)){
          const allowed=new Set(output.candidates.flatMap(key=>candidates.get(key).sourceMessages));
          if(output.evidence.some(message=>message!==job.message&&!allowed.has(message)))throw Error('群消息依据不属于选定候选');
        }
        // Unaddressed bots may only follow a question Baymax actually directed
        // to that bot. This is in addition to model classification and dedup.
        const botAnchors=job.sender_type==='app'&&['followup','ambiguous'].includes(output.kind)
          ?output.candidates.map(key=>recent.rows.find(row=>candidates.get(key).sourceMessages.includes(row.id)
            &&ownMention(row,this.config.botId,job.sender))):[];
        if(job.sender_type==='app'&&(!botAnchors.length||botAnchors.some(anchor=>!anchor))){
          this.queue.finish(job.message,{token:job.claim_token});
          if(output.kind==='new_task')this.store.run("UPDATE awareness_intake SET error='unmentioned-bot-assignment-not-admitted' WHERE app=? AND chat=? AND message=?",job.app,job.chat,job.message);
          return;
        }
        const selectedSubject=selected?.kind==='task'&&recent.declaredSubject
          ?this.store.one("SELECT value FROM meta WHERE key=?",'task-subject:'+selected.task):null;
        let selectedMatches=true;
        if(selected?.kind==='task'&&recent.declaredSubject){
          let value;try{value=JSON.parse(selectedSubject?.value||'null')?.subject;}catch{}
          selectedMatches=recent.declaredSubject==='task:'+selected.task||value===recent.declaredSubject;
        }
        if((recent.subjectAmbiguous||!selectedMatches)&&output.kind==='followup'){
          if((await this.read(job.message,event)).hash!==current.hash)throw changed('当前消息在判断期间已变化');
          if(job.sender_type==='user'&&output.replyNeeded){
            const safeDecision={kind:'ambiguous',replyNeeded:true,eventHash:current.hash,evidence:[],complete:false,target:null};
            if(!this.queue.remember(job.message,job.claim_token,safeDecision))return;
            this.queue.finish(job.message,{token:job.claim_token,reply:'为确保没有关联错任务，请补充仓库、文档链接或原话题，我再继续。'});
          }else this.queue.finish(job.message,{token:job.claim_token});
          return;
        }
        if((await this.read(job.message,event)).hash!==current.hash)throw changed('当前消息在判断期间已变化');
        const evidence=[];
        for(const message of output.evidence.filter(x=>x!==job.message)){
          const checked=await this.read(message);
          if(checked.hash!==recent.hashes.get(message))throw changed('关联证据在判断期间已变化');
          evidence.push({id:message,hash:checked.hash});
        }
        for(const botAnchor of botAnchors.filter(Boolean))if(!evidence.some(x=>x.id===botAnchor.id)){
          const checked=await this.read(botAnchor.id);
          if(checked.hash!==recent.hashes.get(botAnchor.id))throw changed('机器人提问锚已变化');
          evidence.push({id:botAnchor.id,hash:checked.hash});
        }
        // An already delivered Baymax reply in this exact platform topic
        // must be visible to the answer model to avoid a duplicate reply.
        if(selected){
          for(const row of recent.rows.filter(x=>x.sender===this.config.botId&&x.root===selected.root&&x.created>=job.created)){
            if(evidence.length>=8||evidence.some(x=>x.id===row.id))continue;
            const checked=await this.read(row.id);
            if(checked.hash!==recent.hashes.get(row.id))throw changed('关联回复在判断期间已变化');
            evidence.push({id:row.id,hash:checked.hash});
          }
        }
        decision={kind:output.kind,replyNeeded:output.replyNeeded,eventHash:current.hash,evidence,complete:built.input.complete,
          target:selected?{kind:selected.kind,root:selected.root,task:selected.task}:null};
        if(!this.queue.remember(job.message,job.claim_token,decision))return;
      }
      if(current.hash!==decision.eventHash)throw changed('当前消息已变化');
      const evidence=[];
      for(const item of decision.evidence){const checked=await this.read(item.id);if(checked.hash!==item.hash)throw changed('关联证据已变化');evidence.push(checked.row);}
      if(job.sender_type==='app'&&!evidence.some(row=>ownMention(row,this.config.botId,job.sender)))throw Error('机器人来源不再可核验');
      if(job.sender_type==='app'&&['followup','ambiguous'].includes(decision.kind)){
        const key=decision.target?.root||evidence.find(row=>ownMention(row,this.config.botId,job.sender))?.root
          ||evidence.find(row=>ownMention(row,this.config.botId,job.sender))?.id;
        const hash=createHash('sha256').update(current.row.text.trim().replace(/\s+/g,' ').toLowerCase()).digest('hex');
        if(!this.queue.reserveBot(job.message,job.claim_token,job.sender,key,hash)){
          this.queue.finish(job.message,{token:job.claim_token});return;
        }
      }
      if(decision.kind==='new_task'){
        if(job.sender_type==='app'){
          this.queue.finish(job.message,{token:job.claim_token});
          this.store.run("UPDATE awareness_intake SET error='unmentioned-bot-assignment-not-admitted' WHERE app=? AND chat=? AND message=?",job.app,job.chat,job.message);return;
        }
        if(!directName(current.row.text)||!this.onNewTask){this.queue.finish(job.message,{token:job.claim_token});return;}
        const accepted=await this.onNewTask({...event,text:current.row.text,created:job.created,
          root:current.row.root,parent:current.row.parent,mentions:current.row.mentions,mentioned:current.row.mentioned});
        if(!accepted?.queued&&!accepted?.duplicate&&!accepted?.created)throw Error('新任务未登记');
        this.queue.finish(job.message,{token:job.claim_token});return;
      }
      if(decision.kind==='followup'&&decision.target?.kind==='task'){
        if(!this.admitObservation)throw Error('任务观察入口不可用');
        const sourceEvidence=evidence.filter(x=>x.id===decision.target.root||x.root===decision.target.root||x.parent===decision.target.root)
          .slice(0,4).map(x=>x.id);
        try{
          const accepted=await this.admitObservation({taskId:decision.target.task,event:{...event,text:current.row.text,created:job.created},
            evidence:sourceEvidence,classificationId:job.message});
          if(!accepted?.queued&&!(accepted?.duplicate&&['queued','evaluated'].includes(accepted.state)))
            throw Object.assign(Error('任务观察已取消或不可用'),{code:accepted?.duplicate?'OBSERVATION_CANCELED':'OBSERVATION_UNAVAILABLE'});
        }catch(error){
          // A public answer and an inferred task association are independent.
          // Keep only IDs for future re-evaluation, and still answer from the
          // separately verified public evidence when possible.
          if(sourceEvidence.length)this.queue.deferObservation(job.message,job.claim_token,decision.target.task,sourceEvidence,{blocked:error?.code==='OBSERVATION_CANCELED'});
        }
      }
      if(!decision.replyNeeded||!['followup','ambiguous'].includes(decision.kind)){
        this.queue.finish(job.message,{token:job.claim_token});return;
      }
      if(decision.kind==='ambiguous'){
        const addressed=current.row.mentioned||directName(current.row.text)
          ||evidence.some(row=>ownMention(row,this.config.botId,job.sender));
        if(!addressed){this.queue.finish(job.message,{token:job.claim_token});return;}
        if(evidence.length<2)throw Error('多义候选证据不足');
        const choices=evidence.slice(0,3).map(row=>row.text.replace(/<\/?at\b[^>]*>/gi,'').replace(/[@＠]/g,'').replace(/\s+/g,' ').slice(0,90));
        if(choices.some(text=>!text.trim()))throw Error('多义候选正文不可读');
        if((await this.read(job.message,event)).hash!==decision.eventHash)throw changed('当前消息已变化');
        for(const item of decision.evidence)if((await this.read(item.id)).hash!==item.hash)throw changed('关联证据已变化');
        if(this.store.one('SELECT id FROM messages WHERE app=? AND id=?',job.app,job.message)
          ||this.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',job.app,job.message)){
          this.queue.finish(job.message,{token:job.claim_token});return;
        }
        this.queue.finish(job.message,{token:job.claim_token,
          reply:'我不确定你指的是哪一项。请帮我确认：\n'+choices.map((text,index)=>`${index+1}. ${text}`).join('\n')});
        return;
      }
      const input=buildPublicAnswerInput({app:this.config.appId,chat:this.config.chatId,botId:this.config.botId,
        event:current.row,evidence,historicalIds:evidence.filter(row=>this.registeredHistorical(row)).map(row=>row.id),
        complete:decision.complete===true&&!current.row.partial&&evidence.every(x=>!x.partial),now:this.clock()});
      const result=await this.answer(input,this.config,{signal});signal.throwIfAborted();
      if(typeof result?.reply!=='string'||/[@＠]|<\/?at\b/i.test(result.reply)||!Array.isArray(result.evidence)||!result.evidence.every(x=>decision.evidence.some(y=>y.id===x))
        ||(result.reply.trim().length===0)!==(result.evidence.length===0))throw Error('公开答复来源不可核验');
      if((await this.read(job.message,event)).hash!==decision.eventHash)throw changed('当前消息已变化');
      for(const item of decision.evidence)if((await this.read(item.id)).hash!==item.hash)throw changed('关联证据已变化');
      if(this.store.one('SELECT id FROM messages WHERE app=? AND id=?',job.app,job.message)
        ||this.store.one('SELECT id FROM conversation_messages WHERE app=? AND id=?',job.app,job.message)){
        this.queue.finish(job.message,{token:job.claim_token});return;
      }
      this.queue.finish(job.message,{token:job.claim_token,reply:result.reply.trim()||null});
    }catch(error){
      if(job){
        if(error?.code==='AWARENESS_SOURCE_CHANGED'||error?.code==='MESSAGE_DELETED'){
          const result=this.queue.invalidate(job.message,{token:job.claim_token,deleted:error.code==='MESSAGE_DELETED'&&error.awarenessMessage===job.message});
          if(['stale-claim','missing'].includes(result.status))return;
        }else this.queue.retry(job.message,job.claim_token);
      }
    }
    finally{this.busy=false;}
  }
  async retryObservation(){
    const pending=this.queue.claimObservation();if(!pending)return;
    try{
      const job=this.store.one('SELECT * FROM awareness_intake WHERE app=? AND chat=? AND message=?',pending.app,pending.chat,pending.message);
      if(!job?.decision||!this.admitObservation)throw Error('待关联观察不可用');
      const decision=JSON.parse(job.decision),event=sourceEvent(job),current=await this.read(job.message,event);
      if(current.hash!==decision.eventHash)throw changed('当前消息已变化');
      for(const item of decision.evidence)if((await this.read(item.id)).hash!==item.hash)throw changed('关联证据已变化');
      const evidence=JSON.parse(pending.evidence);
      const accepted=await this.admitObservation({taskId:pending.task,event:{...event,text:current.row.text,created:job.created},evidence,classificationId:job.message});
      if(!accepted?.queued&&!(accepted?.duplicate&&['queued','evaluated'].includes(accepted.state)))
        throw Object.assign(Error('任务观察已取消或不可用'),{code:accepted?.duplicate?'OBSERVATION_CANCELED':'OBSERVATION_UNAVAILABLE'});
      this.queue.finishObservation(pending.message,pending.claim_token,{done:true});
    }catch(error){
      this.queue.finishObservation(pending.message,pending.claim_token,{blocked:['AWARENESS_SOURCE_CHANGED','MESSAGE_DELETED','OBSERVATION_CANCELED'].includes(error?.code)});
    }
  }
}
