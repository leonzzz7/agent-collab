import * as lark from '@larksuiteoapi/node-sdk';
import {announcementText} from './announcements.mjs';
import {messageContent} from './message-content.mjs';
import {prepareImages} from './image-input.mjs';
import {decode} from './conversations.mjs';
import {readPublicGroupContext} from './public-group-context.mjs';
import {replyMessage} from './reply-card.mjs';
import {createHash} from 'node:crypto';
const quietLogger={error(){},warn(){},info(){},debug(){},trace(){}};
const messageReadParams={card_msg_content_type:'user_card_content',with_sender_name:true};

export function normalize(app,data,botId) {
  const m=data.message,s=data.sender;
  if(!m || !s || !['text','post','image','interactive'].includes(m.message_type))return null;
  const parsed=messageContent(m.message_type,m.content,m.mentions,botId);
  const text=parsed.text;
  const mentions=(m.mentions||[]).map(m=>({...m,id:typeof m.id==='string'?{open_id:m.id}:m.id}));
  return {app,id:m.message_id,chat:m.chat_id,root:m.root_id||null,parent:m.parent_id||null,
    chatType:m.chat_type, created:Number(m.create_time)||null,
    thread:m.thread_id||null,sender:s.sender_id?.open_id,senderType:s.sender_type==='bot'?'app':s.sender_type,
    mentions:mentions.map(m=>({id:m.id?.open_id||m.id,name:m.name})),
    text:text.trim(),attachments:parsed.attachments,contentPartial:parsed.partial,mentioned:mentions.some(m=>m.id?.open_id===botId)};
}
export class Feishu {
  static async discover(appId,appSecret){
    const auth=await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({app_id:appId,app_secret:appSecret}),signal:AbortSignal.timeout(15000)});
    const a=await auth.json();if(a.code!==0||!a.tenant_access_token)throw Error('应用认证失败，请核对 App ID 和 App Secret');
    const r=await fetch('https://open.feishu.cn/open-apis/bot/v3/info',{headers:{Authorization:'Bearer '+a.tenant_access_token},signal:AbortSignal.timeout(15000)});
    const b=await r.json();if(b.code!==0||!b.bot?.open_id)throw Error('未发现机器人能力，请先启用并发布应用机器人');
    return {botId:b.bot.open_id,name:b.bot.app_name||'开发助手'};
  }
  constructor(config) {
    this.config=config;
    this.client=new lark.Client({appId:config.appId,appSecret:config.appSecret,logger:quietLogger,loggerLevel:lark.LoggerLevel.error});
  }
  forGroup(chatId,since) {
    // Per-group data paths share the app API client, never open another listener.
    const group=Object.create(Feishu.prototype);
    group.config={...this.config,chatId,since,chatType:'group'};
    group.client=this.client;
    return group;
  }
  forPrivate(chatId,since) {
    const direct=this.forGroup(chatId,since);
    direct.config.chatType='p2p';
    // A private inbox has no group announcement or member directory.
    direct.announcement=undefined;
    direct.bots=undefined;
    return direct;
  }
  async getMessage(messageId){
    const r=await this.client.im.message.get({path:{message_id:messageId},params:{...messageReadParams}});
    const message=r.data?.items?.find(m=>m.message_id===messageId);
    if(r.code===0&&message?.deleted){const error=Error('原消息已撤回');error.code='MESSAGE_DELETED';throw error;}
    if(r.code!==0||!message)throw Error('原消息或卡片正文不可读');
    return message;
  }
  async liveEvent(data){
    const m=data.message,s=data.sender;
    if(!m||!s)return null;
    if(m.message_type!=='interactive'&&(!['bot','app'].includes(s.sender_type)||s.sender_id?.open_id))return normalize(this.config.appId,data,this.config.botId);
    const full=await this.getMessage(m.message_id),sender=full.sender;
    const bot=['bot','app'].includes(s.sender_type);
    const actual=bot?sender?.open_bot_id:sender?.id;
    if(full.chat_id!==m.chat_id||!/^ou_[\w-]+$/.test(actual||'')
      ||(bot?!['app','bot'].includes(sender?.sender_type):sender?.sender_type!=='user')
      ||(s.sender_id?.open_id&&s.sender_id.open_id!==actual)
      ||(s.sender_id?.app_id&&s.sender_id.app_id!==sender?.id))throw Error('消息发送者或会话校验失败');
    // Event mentions are receiver-local platform evidence. Card body aliases
    // and a missing history mention list must not override live routing.
    const event=this.fromHistory({...full,...(Array.isArray(m.mentions)?{mentions:m.mentions}:{})},m.root_id||null);
    return event?{...event,chatType:m.chat_type,source:'platform-event'}:null;
  }
  async joinedChats() {
    const groups=new Map(),seen=new Set();
    let page_token;
    for(let page=0;page<100;page++){
      const r=await this.client.im.chat.list({params:{page_size:100,...(page_token?{page_token}:{})}});
      const data=r.data;
      if(r.code!==0||!Array.isArray(data?.items)||typeof data.has_more!=='boolean')throw Error('无法读取完整入群清单');
      for(const item of data.items){
        if(!/^oc_[a-zA-Z0-9_-]+$/.test(item.chat_id||''))throw Error('入群清单包含无效群 ID');
        if(item.chat_mode==='p2p')continue;
        // Never coerce a missing flag or a string into evidence of an internal group.
        const external=typeof item.external==='boolean'?item.external:null;
        const prior=groups.get(item.chat_id);
        groups.set(item.chat_id,{name:typeof item.name==='string'?item.name:'',
          external:prior&&prior.external!==external?null:external});
      }
      if(!data.has_more)return groups;
      page_token=data.page_token;
      if(!page_token||seen.has(page_token))throw Error('入群清单分页不完整');
      seen.add(page_token);
    }
    throw Error('入群清单超过分页上限');
  }
  prepare(out) {
    const ownerReport=out.owner_report===1;
    const directed=out.reply_to!=null||out.reply_peer!=null||out.reply_quote!=null;
    if(ownerReport&&(directed||!/^ou_[\w-]+$/.test(this.config.owner||'')||out.body.includes('\n[agent-collab:v1]')
      ||(out.receive_id_type==='open_id'?out.chat!==this.config.owner:out.chat!==this.config.chatId)
      ||(out.root!=null&&!/^om_[\w-]+$/.test(out.root))
      ||(this.config.chatType!=='p2p'&&out.receive_id_type!=='open_id'&&!/^om_[\w-]+$/.test(out.root||''))
      ||(out.receive_id_type&& !['open_id','chat_id'].includes(out.receive_id_type))))throw Error('安装者回报的身份或通道无效');
    if(directed&&(typeof out.reply_to!=='string'||!/^om_[\w-]+$/.test(out.reply_to)||typeof out.reply_peer!=='string'||!/^ou_[\w-]+$/.test(out.reply_peer)
      ||typeof out.root!=='string'||!/^om_[\w-]+$/.test(out.root)||out.chat!==this.config.chatId||this.config.chatType==='p2p'
      ||typeof out.reply_quote!=='string'||[...out.reply_quote].length>240
      ||out.receive_id_type&&out.receive_id_type!=='chat_id'||out.reply_peer===this.config.botId
      ||out.body.includes('\n[agent-collab:v1]')))throw Error('定向机器人回复的来源或通道无效');
    let presentation;try{presentation=out.presentation?JSON.parse(out.presentation):null;}catch{presentation=null;}
    const ownerMention=ownerReport&&this.config.chatType!=='p2p'&&out.receive_id_type!=='open_id'?this.config.owner:null;
    const data={...replyMessage(out.body,presentation,{mention:directed?out.reply_peer:ownerMention,
      quote:directed?{id:out.reply_to,text:out.reply_quote}:null,
      recipients:out.registered_recipients||null,protocolPeer:out.protocol_peer||null,
      legacyFallback:!!out.legacy_fallback}),uuid:out.id};
    const privateReply=this.config.chatType==='p2p'&&out.chat===this.config.chatId&&out.receive_id_type!=='open_id';
    const replyTo=directed?out.reply_to:out.root;
    return {data,privateReply,replyTo};
  }
  async send(out) {
    const prepared=this.prepare(out);
    let {data}=prepared;
    const {replyTo,privateReply}=prepared;
    if(out.prepared_payload){
      const saved=JSON.parse(out.prepared_payload);
      if(!saved||!['text','interactive'].includes(saved.msg_type)||typeof saved.content!=='string'||saved.uuid!==out.id)throw Error('已保存的投递正文无效');
      data=saved;
    }
    const response=replyTo
      ?await this.client.im.message.reply({path:{message_id:replyTo},data:{...data,reply_in_thread:!privateReply}})
      :await this.client.im.message.create({params:{receive_id_type:out.receive_id_type||'chat_id'},data:{...data,receive_id:out.chat}});
    if(response.code!==0 || !response.data?.message_id)throw Error(`飞书发送失败 (${response.code})`);
    return out.receive_id_type==='open_id'?{messageId:response.data.message_id,chatId:response.data.chat_id}:response.data.message_id;
  }
  async ownerMember(chat,owner){
    if(!/^oc_[\w-]+$/.test(chat||'')||!/^ou_[\w-]+$/.test(owner||''))return null;
    const seen=new Set();let page_token;
    try{
      for(let page=0;page<5;page++){
        const r=await this.client.request({method:'GET',url:`/open-apis/im/v1/chats/${encodeURIComponent(chat)}/members`,timeout:5000,
          params:{member_id_type:'open_id',page_size:100,...(page_token?{page_token}:{})}});
        const data=r.data;
        if(r.code!==0||!Array.isArray(data?.items)||typeof data.has_more!=='boolean')return null;
        if(data.items.some(x=>x.member_id_type==='open_id'&&x.member_id===owner))return true;
        if(!data.has_more)return data.trigger_security_conf_limit?null:false;
        const next=data.page_token;
        if(typeof next!=='string'||!next.trim()||seen.has(next))return null;
        seen.add(next);page_token=next;
      }
    }catch{}
    return null;
  }
  async reactionRequest(method,message,extra={}){
    try{
      const r=await this.client.request({method,url:`/open-apis/im/v1/messages/${encodeURIComponent(message)}/reactions`,timeout:5000,...extra});
      if(r.code!==0)throw Error();
      return r.data;
    }catch{throw Error('飞书表情接口未完成');}
  }
  async ownReactions(message,emoji){
    const ids=[],seen=new Set();let page_token;
    for(let page=0;page<10;page++){
      const data=await this.reactionRequest('GET',message,{params:{reaction_type:emoji,page_size:50,...(page_token?{page_token}:{})}});
      if(!Array.isArray(data?.items)||typeof data.has_more!=='boolean')throw Error('表情列表不完整');
      for(const r of data.items)if(r.operator?.operator_type==='app'&&r.operator.operator_id===this.config.appId
        &&r.reaction_type?.emoji_type===emoji&&typeof r.reaction_id==='string')ids.push(r.reaction_id);
      if(!data.has_more)return [...new Set(ids)];
      page_token=data.page_token;
      if(!page_token||seen.has(page_token))throw Error('表情分页不完整');
      seen.add(page_token);
    }
    throw Error('表情超过分页上限');
  }
  async addReaction(message,emoji){
    const data=await this.reactionRequest('POST',message,{data:{reaction_type:{emoji_type:emoji}}});
    if(!data?.reaction_id)throw Error('添加表情缺少回执');
    return data.reaction_id;
  }
  async removeReaction(message,id){
    await this.reactionRequest('DELETE',message,{url:`/open-apis/im/v1/messages/${encodeURIComponent(message)}/reactions/${encodeURIComponent(id)}`});
  }
  async bots(chat){
    let r;try{r=await this.client.request({method:'GET',url:`/open-apis/im/v1/chats/${encodeURIComponent(chat)}/members/bots`});}catch(e){throw Error('群机器人名录读取失败（'+(e.response?.data?.code||'network')+'）');}
    if(r.code!==0)throw Error('无法读取群机器人身份');
    return r.data?.items||[];
  }
  async participants(chat){
    if(!/^oc_[\w-]+$/.test(chat||''))throw Error('群成员目录需要有效群 ID');
    const members=new Map(),tokens=new Set();let page_token,total,complete=false;
    const add=(id,name,type)=>{
      if(typeof id!=='string'||!/^ou_[\w-]+$/.test(id)||id.length>200
        ||typeof name!=='string'||!name.trim()||name.length>2000)throw Error('群成员目录包含无效身份');
      const old=members.get(id);
      if(old&&(old.type!==type||old.name!==name))throw Error('群成员目录存在冲突身份');
      members.set(id,{id,name,type});
    };
    for(let page=0;page<5;page++){
      let response;
      try{response=await this.client.request({method:'GET',url:`/open-apis/im/v1/chats/${encodeURIComponent(chat)}/members`,timeout:5000,
        params:{member_id_type:'open_id',page_size:100,...(page_token?{page_token}:{})}});}
      catch{throw Error('群成员目录读取失败');}
      const data=response?.data;
      if(response?.code!==0||!Array.isArray(data?.items)||typeof data.has_more!=='boolean'
        ||data.trigger_security_conf_limit)throw Error('群成员目录不完整');
      if(data.member_total!==undefined){
        if(!Number.isSafeInteger(data.member_total)||data.member_total<0||total!==undefined&&total!==data.member_total)throw Error('群成员目录总数不一致');
        total=data.member_total;
      }
      for(const member of data.items){
        if(member?.member_id_type!=='open_id'||member.is_agent!==undefined&&member.is_agent!==false)throw Error('群成员目录包含无效真人身份');
        add(member.member_id,member.name,'user');
      }
      if(!data.has_more){complete=true;break;}
      const next=data.page_token;
      if(typeof next!=='string'||!next.trim()||tokens.has(next))throw Error('群成员目录分页不完整');
      tokens.add(next);page_token=next;
    }
    if(!complete||total!==undefined&&members.size!==total)throw Error('群成员目录未完整读取');
    const bots=await this.bots(chat);
    if(!Array.isArray(bots))throw Error('群机器人目录不完整');
    for(const bot of bots)add(bot?.bot_id,bot?.bot_name,'app');
    return [...members.values()];
  }
  async announcement(chat){
    const url=`/open-apis/docx/v1/chats/${encodeURIComponent(chat)}/announcement`;
    const get=async(path,params)=>{
      let r;try{r=await this.client.request({method:'GET',url:path,params});}catch(e){throw Error(`群公告读取失败（${e.response?.data?.code||'网络或应用权限'}），保留已有记忆`);}
      if(r.code!==0)throw Error(`群公告读取失败（${r.code}），保留已有记忆`);return r.data;
    };
    const meta=await get(url);
    if(meta?.announcement_type!=='docx')throw Error('当前仅支持新版 docx 群公告，未假定已读取旧版内容');
    if(!Number.isSafeInteger(meta.revision_id))throw Error('群公告缺少版本号，未保存不完整正文');
    const items=[],tokens=new Set();let page_token,complete=false;
    for(let page=0;page<10;page++){
      const data=await get(url+'/blocks',{page_size:100,revision_id:-1,...(page_token?{page_token}:{})});
      if(!Array.isArray(data?.items))throw Error('群公告缺少块列表，未保存不完整正文');items.push(...data.items);
      if(!data.has_more){complete=true;break;}
      if(!data.page_token||tokens.has(data.page_token))throw Error('群公告分页游标异常，未保存不完整正文');
      tokens.add(data.page_token);page_token=data.page_token;
    }
    if(!complete)throw Error('群公告超过分页上限，未保存不完整正文');
    const after=await get(url);if(after?.revision_id!==meta.revision_id)throw Error('群公告读取期间发生更新，待下次工作前重新读取');
    return {text:announcementText(items,chat),revision:String(meta.revision_id),source:'feishu:docx-announcement:'+chat,updatedAt:meta.update_time_v2||meta.update_time};
  }
  async history(chat,{start,limit=50}={}) {
    const params={container_id_type:'chat',container_id:chat,page_size:Math.min(50,limit),sort_type:'ByCreateTimeDesc',...messageReadParams};
    if(start)params.start_time=String(start);
    const r=await this.client.im.message.list({params});
    if(r.code!==0)throw Error(`历史读取失败 (${r.code})`);
    return {items:r.data?.items||[],hasMore:!!r.data?.has_more};
  }
  async replay(container,type,start,{maxPages=10,pageToken,anchor,anchorCount,end}={}) {
    if(!Number.isInteger(maxPages)||maxPages<2)throw Error('消息补收分页上限无效');
    const items=[],seenIds=new Set(),seenPages=new Set();let page_token=pageToken,lastTime=-Infinity;
    for(let page=0;page<maxPages;page++){
      const params={container_id_type:type,container_id:container,page_size:50,sort_type:'ByCreateTimeAsc',...messageReadParams};
      if(type!=='thread')params.start_time=String(start);
      if(type!=='thread'&&Number.isSafeInteger(end))params.end_time=String(end);
      if(page_token)params.page_token=page_token;
      const r=await this.client.im.message.list({params});if(r.code!==0){
        const error=Error(`补取消息失败 (${r.code})`);
        if(pageToken&&r.code===230001&&/(?:page[_ ]?token.*(?:invalid|expired)|(?:invalid|expired).*page[_ ]?token)/i.test(r.msg||''))error.code='REPLAY_CURSOR_INVALID';
        throw error;
      }
      if(!Array.isArray(r.data?.items)||typeof r.data.has_more!=='boolean')throw Error('补取消息页面不完整');
      const batch=r.data?.items||[];
      // The first page of a continued scan repeats the last page already
      // processed. A changed page makes its opaque continuation unsafe.
      const fingerprint=entries=>createHash('sha256').update(JSON.stringify(entries.map(m=>[m.message_id,m.create_time,m.update_time,m.updated,m.deleted]))).digest('hex');
      if(page===0&&anchor&&(!Number.isInteger(anchorCount)||anchorCount<1||batch.length<anchorCount||fingerprint(batch.slice(0,anchorCount))!==anchor)){
        const error=Error('历史分页期间消息发生变化，保留缺口并重扫');error.code='REPLAY_PAGE_CHANGED';throw error;
      }
      for(const m of batch){
        const created=Number(m.create_time);
        if(!m.message_id||!Number.isSafeInteger(created)||created<=0||created<lastTime){const error=Error('历史消息身份、顺序或时间无法核验，保留分页缺口');error.code='REPLAY_PAGE_CHANGED';throw error;}
        if(seenIds.has(m.message_id)){const error=Error('历史分页包含重复消息，保留缺口并重扫');error.code='REPLAY_PAGE_CHANGED';throw error;}
        seenIds.add(m.message_id);lastTime=created;
      }
      const recent=batch.filter(m=>Number(m.create_time)>=start*1000
        &&(type!=='thread'||!Number.isSafeInteger(end)||Number(m.create_time)<=(end*1000+999)));
      const missing=recent.filter(m=>{
        if(!['app','bot'].includes(m.sender?.sender_type)||m.sender?.id_type!=='app_id'||m.sender?.open_bot_id)return false;
        if(this.config.botMessageSince&&(!Number(m.create_time)||Number(m.create_time)<this.config.botMessageSince))return false;
        return (m.mentions||[]).some(x=>(typeof x.id==='string'?x.id:x.id?.open_id)===this.config.botId)
          ||!!decode(messageContent(m.msg_type,m.body?.content,m.mentions,this.config.botId).text).envelope;
      });
      for(const m of missing){
        const full=await this.getMessage(m.message_id),sender=full.sender;
        if((m.chat_id&&full.chat_id!==m.chat_id)||sender?.id!==m.sender.id||!/^ou_[\w-]+$/.test(sender.open_bot_id||''))throw Error('历史机器人身份校验失败，保留补收检查点');
        m.sender={...m.sender,open_bot_id:sender.open_bot_id};
      }
      items.push(...recent);
      // Keep an anchor for the last page, allowing later thread scans to resume
      // there without re-reading the entire old topic. It is not a snapshot:
      // a changed anchor invalidates the cursor and leaves the watermark intact.
      // Stop at the first page containing messages beyond this scan's fixed
      // cutoff. Otherwise a long stream of new messages could advance the tail
      // beyond unread pages and silently lose them on the next scan.
      if(type==='thread'&&Number.isSafeInteger(end)&&batch.some(m=>Number(m.create_time)>end*1000+999)){
        return {items,complete:true,tailPageToken:page_token||null,tailAnchor:fingerprint(batch),tailCount:batch.length};
      }
      if(!r.data.has_more)return {items,complete:true,...(type==='thread'&&batch.length?{
        tailPageToken:page_token||null,tailAnchor:fingerprint(batch),tailCount:batch.length}:{})};
      const next=r.data.page_token;
      if(typeof next!=='string'||!next||next===page_token||seenPages.has(next))throw Error('飞书分页缺少有效游标，不能宣称消息已补齐');
      if(page===maxPages-1){
        if(!page_token)throw Error('消息分页无法保留重叠页');
        return {items,complete:false,nextPageToken:page_token,nextAnchor:fingerprint(batch),nextAnchorCount:batch.length};
      }
      if(page_token)seenPages.add(page_token);page_token=next;
    }
    throw Error('消息分页缺少结束状态');
  }
  async thread(root){
    const r=await this.client.im.message.get({path:{message_id:root},params:{...messageReadParams}});if(r.code!==0)throw Error('无法读取原咨询消息');
    return r.data?.items?.[0]?.thread_id||null;
  }
  async topicContext(root){
    // Read only this topic. Never fill missing context with unrelated group traffic.
    try{
      const r=await this.client.im.message.get({path:{message_id:root},params:{...messageReadParams}});
      if(r.code!==0||!r.data?.items?.length||r.data.items[0]?.message_id!==root||r.data.items[0]?.deleted)return {available:false,reason:'原消息不可读'};
      const first=r.data.items[0];
      if((this.config.since ? first.chat_id!==this.config.chatId : first.chat_id&&first.chat_id!==this.config.chatId)
        || (this.config.since && Number(first.create_time)<this.config.since))return {available:false,reason:'引用不属于绑定群，未读取'};
      let items=[first],partial=false;const groupOnly=new Set();
      const topicRoot=first.root_id||root;
      let thread=first.thread_id,verifiedRoot=topicRoot===root,rootCreated=first.create_time;
      if(topicRoot!==root){
        try{
          const top=await this.getMessage(topicRoot);
          if(top.chat_id!==this.config.chatId||(top.root_id&&top.root_id!==topicRoot)
            ||(thread&&top.thread_id&&thread!==top.thread_id)){thread=null;partial=true;}
          else{
            verifiedRoot=true;rootCreated=top.create_time;thread=thread||top.thread_id;
            if(!thread)partial=true;
            if(!this.config.since||Number(top.create_time)>=this.config.since)items.push(top);
            else partial=true;
          }
        }catch{thread=null;partial=true;}
      }
      if(thread){
        try{
          const replies=await this.client.im.message.list({params:{container_id_type:'thread',container_id:thread,page_size:20,sort_type:'ByCreateTimeDesc',...messageReadParams}});
          if(replies.code===0&&Array.isArray(replies.data?.items)&&typeof replies.data.has_more==='boolean'){
            const matching=replies.data.items.filter(m=>(!m.root_id||m.root_id===topicRoot)&&(!m.thread_id||m.thread_id===thread));
            items.push(...matching.reverse());partial||=!!replies.data?.has_more||matching.length!==replies.data.items.length;
          }else partial=true;
        }catch{partial=true;}
      }
      if(this.config.chatType!=='p2p'){
        // Some native quote replies appear in group history rather than the
        // thread container. Merge only messages with an explicit relationship
        // to this root; a shared sender or similar text is not evidence.
        let pageToken;const seenPages=new Set();
        try{
          for(let page=0;page<2;page++){
            const params={container_id_type:'chat',container_id:this.config.chatId,page_size:50,
              sort_type:'ByCreateTimeDesc',...messageReadParams,...(pageToken?{page_token:pageToken}:{})};
            const created=Math.max(Number(rootCreated)||0,Number(this.config.since)||0);
            if(Number.isSafeInteger(created)&&created>0)params.start_time=String(Math.max(0,Math.floor(created/1000)-1));
            const history=await this.client.im.message.list({params});
            if(history.code!==0||!Array.isArray(history.data?.items)||typeof history.data.has_more!=='boolean')throw Error('群历史不完整');
            for(const m of history.data.items){
              if(m.root_id!==root&&m.parent_id!==root
                &&(!verifiedRoot||(m.root_id!==topicRoot&&m.parent_id!==topicRoot)))continue;
              if(m.chat_id!==this.config.chatId){partial=true;continue;}
              if(!items.some(item=>item.message_id===m.message_id))groupOnly.add(m.message_id);
              items.push(m);
            }
            if(!history.data.has_more)break;
            const next=history.data.page_token;
            if(typeof next!=='string'||!next||seenPages.has(next)||page===1){partial=true;break;}
            seenPages.add(next);pageToken=next;
          }
        }catch{partial=true;}
      }
      const seen=new Set();items=items.filter(m=>(m.chat_id===this.config.chatId||m.chat_id===undefined)
        &&(!this.config.since||Number(m.create_time)>=this.config.since)&&!m.deleted&&!seen.has(m.message_id)&&seen.add(m.message_id));
      const original=items.find(m=>m.message_id===root),replies=items.filter(m=>m.message_id!==root)
        .sort((a,b)=>(Number(a.create_time)||0)-(Number(b.create_time)||0));
      if(replies.length>20)partial=true;
      items=[...(original?[original]:[]),...replies.slice(-20)];
      return {available:true,partial,items:items.map(m=>{
        let parsed;
        if(groupOnly.has(m.message_id)&&m.msg_type==='interactive'){
          // The extra group reference is public evidence only: never project
          // hidden execution panels, interactive payloads or protocol tails.
          let removed=false;
          const clean=value=>{
            if(Array.isArray(value))return value.map(clean).filter(x=>x!=null);
            if(!value||typeof value!=='object')return value;
            if(['collapsible_panel','action','button','select_static','select_person','input','date_picker','picker_time','picker_datetime'].includes(value.tag)){
              removed=true;return null;
            }
            return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,clean(item)]));
          };
          try{
            const body=JSON.parse(m.body?.content||'{}'),elements=body.body?.elements||body.elements;
            parsed=messageContent('interactive',{header:body.header,elements:clean(elements)},m.mentions,this.config.botId);
            const protocol=parsed.text.indexOf('[agent-collab:v1]');
            if(protocol>=0){parsed.text=parsed.text.slice(0,protocol).trim();removed=true;}
            parsed.partial||=removed;
          }catch{parsed={text:'[公开卡片正文不可读]',attachments:[],partial:true};}
        }else parsed=messageContent(m.msg_type,m.body?.content,m.mentions,this.config.botId);
        return {id:m.message_id,sender:m.sender,type:m.msg_type,text:parsed.text.slice(0,16000),attachments:parsed.attachments,partial:parsed.partial||parsed.text.length>16000};
      })};
    }catch{return {available:false,reason:'话题上下文读取失败；不能假定已读到原文'};}
  }
  async publicGroupContext(event,options){return readPublicGroupContext(this,event,options);}
  async imageInputs(context){
    return prepareImages(context,(message_id,file_key)=>this.client.im.messageResource.get({path:{message_id,file_key},params:{type:'image'}}));
  }
  fromHistory(m,root){
    const e=normalize(this.config.appId,{message:{...m,message_type:m.msg_type,chat_id:m.chat_id||this.config.chatId,chat_type:m.chat_type||this.config.chatType,root_id:m.root_id||root,content:m.body?.content},sender:{sender_type:m.sender?.sender_type,sender_id:{open_id:m.sender?.open_bot_id||m.sender?.id}}},this.config.botId);
    return e?{...e,source:'platform-history',senderIdType:m.sender?.open_bot_id?'open_id':m.sender?.id_type}:null;
  }
  listen(handler,onGroupJoined=()=>{}) {
    this.ws=new lark.WSClient({appId:this.config.appId,appSecret:this.config.appSecret,logger:quietLogger,loggerLevel:lark.LoggerLevel.error});
    return this.ws.start({eventDispatcher:new lark.EventDispatcher({}).register({
      'im.message.receive_v1':async data=>{const e=await this.liveEvent(data);if(e)await handler(e);},
      'im.chat.member.bot.added_v1':async data=>{
        if(this.config.chatIds)await onGroupJoined('joined',data);
        else if(data.chat_id===this.config.chatId)await onGroupJoined(data.chat_id);
      },
      'im.chat.member.bot.deleted_v1':async data=>{
        if(this.config.chatIds)await onGroupJoined('left',data);
      }
    })});
  }
}
