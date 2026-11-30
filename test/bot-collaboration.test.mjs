import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../lib/store.mjs';
import {Service} from '../lib/service.mjs';
const c={appId:'cli_test',chatId:'oc_group',chatType:'group',botId:'ou_bot',owner:'ou_owner',runtime:'codex',project:'/tmp'};
const event=(text='请解释当前阻碍')=>({app:c.appId,chat:c.chatId,chatType:'group',id:'om_request',root:'om_topic',sender:'ou_peer',senderType:'app',text,mentioned:true,created:Date.now(),source:'platform-event'});
const stop=async(s,svc)=>{svc.disable();await svc.reactions.stop();s.close();};

test('approved notice rule handles requests and feedback while preserving silence and no new exchange',async()=>{
  for(const [question,reply] of [['请说明当前验证范围','尚有浏览器验收未完成。'],['反馈：接口出现403，请说明阻碍','当前缺读取授权，需要负责人确认。'],['收到，谢谢，无需回复','']]){
    const s=new Store(':memory:'),sent=[];
    const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_result';}},c,async(task,kind,prompt)=>{
      assert.ok(prompt.includes('明确请求、问题、结果反馈、修改建议、风险或阻塞信息'));
      assert.ok(prompt.includes('没有新增信息的纯通知、礼貌确认、重复结论，reply 留空'));
      assert.ok(prompt.includes('next 必须为 null，不发起新的自动咨询'));
      assert.ok(!prompt.includes('普通机器人通知：阅读并检查'));
      return {session:'session',text:JSON.stringify({reply,next:null})};
    });
    try{
      const admitted=svc.receive(event(question));await svc.tick();
      assert.equal(s.one('SELECT state FROM jobs WHERE task=?',admitted.task).state,'done');
      if(reply){assert.equal(sent.length,1);assert.equal(sent[0].reply_to,'om_request');assert.equal(sent[0].reply_peer,'ou_peer');assert.equal(sent[0].reply_quote,question);}
      else assert.equal(sent.length,0);
      assert.equal(s.all('SELECT * FROM exchanges').length,0);
    }finally{await stop(s,svc);}
  }
});

test('failed bot turn quotes and addresses its original sender without retrying execution',async()=>{
  const s=new Store(':memory:'),sent=[];let calls=0;
  const svc=new Service(s,{send:async out=>{sent.push(out);return 'om_failed';}},c,async()=>{calls++;throw Error('diagnostic failure');});
  try{
    const admitted=svc.receive(event());await svc.tick();
    assert.equal(calls,1);assert.equal(s.task(admitted.task).state,'failed');
    assert.equal(sent.length,1);assert.equal(sent[0].root,'om_topic');assert.equal(sent[0].reply_to,'om_request');assert.equal(sent[0].reply_peer,'ou_peer');
    assert.ok(sent[0].body.includes('diagnostic failure'));
  }finally{await stop(s,svc);}
});
