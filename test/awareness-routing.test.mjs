import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GroupRouter} from '../lib/group-router.mjs';

test('an explicit natural-name group assignment reaches a real read-only peer job without a fabricated mention',async t=>{
  const root=mkdtempSync(join(tmpdir(),'awareness-routing-')),chat='oc_a';
  const config={appId:'cli_a',botId:'ou_bot',owner:'ou_owner',chatId:chat,chatIds:[chat],project:'/tmp',runtime:'codex'};
  let raw,seen;
  const transport={joinedChats:async()=>new Map([[chat,{name:'test',external:false}]]),forGroup(){return {
    bots:async()=>[],participants:async()=>[],announcement:async()=>({text:'',revision:'1',source:'test'}),
    getMessage:async()=>raw,history:async()=>({items:[],hasMore:false}),
    topicContext:async()=>({available:true,partial:false,items:[]}),send:async()=> 'om_sent',
  };}};
  const router=new GroupRouter({config,root,transport,saveConfig(){},deleteThreads:async()=>{},
    awarenessOptions:{classify:async()=>({kind:'new_task',candidates:[],evidence:[],replyNeeded:false})},
    runner:async(_task,_kind,_prompt,options)=>{seen=options;return {session:'test-session',text:JSON.stringify({reply:'已核查',next:null})};}});
  t.after(async()=>{await router.stop();rmSync(root,{recursive:true,force:true});});
  await router.reconcile();await Promise.all([...router.groups.values()].flatMap(g=>[...g.pending.values()]));
  const created=Date.now()+1;
  raw={message_id:'om_request',chat_id:chat,create_time:String(created),msg_type:'text',
    sender:{sender_type:'user',id:'ou_peer'},body:{content:JSON.stringify({text:'请Baymax帮我查一下这个问题'})}};
  const event={app:config.appId,chat,id:'om_request',sender:'ou_peer',senderType:'user',chatType:'group',
    created,root:null,parent:null,mentioned:false,mentions:[],text:'请Baymax帮我查一下这个问题'};
  assert.equal(router.route(event,'platform-event').ignored,'unrelated');
  const group=router.groups.get(chat);assert.equal(group.service.awareness.pending(),true);
  await group.service.awareness.process();
  const job=group.store.one("SELECT * FROM jobs WHERE kind='conversation'");assert.ok(job);
  assert.equal(JSON.parse(job.input).event.mentioned,false);
  assert.equal(JSON.parse(job.input).event.sender,'ou_peer');
  await group.service.tick();
  assert.equal(seen.referenceOnly,true);
  assert.equal(seen.peerReview,true);
});
