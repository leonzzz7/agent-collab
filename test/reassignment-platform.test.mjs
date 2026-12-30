import test from 'node:test';
import assert from 'node:assert/strict';
import {readReassignmentPlatform,verifyReassignmentPlatform,reassignmentEventHash,reassignmentBodyHash} from '../lib/reassignment-platform.mjs';

const config={appId:'cli_app',botId:'ou_bot',owner:'ou_owner'};
const subject='https://github.com/example/project/pull/124';
const sourceText='PR #124 已完成独立评审，发现两项风险。';
function fixture(){
  const source={message_id:'om_source',chat_id:'oc_group',root_id:'om_old_root',parent_id:'om_old_root',
    create_time:'1800000000000',msg_type:'text',sender:{sender_type:'app',id:'cli_peer',open_bot_id:'ou_peer'},
    mentions:[{id:'ou_bot'}],body:{content:JSON.stringify({text:sourceText})}};
  const invitation={message_id:'om_invitation',chat_id:'oc_group',root_id:'om_new_root',parent_id:'om_new_root',
    create_time:'1799999999000',msg_type:'text',sender:{sender_type:'app',id:'cli_app',open_bot_id:'ou_bot'},
    mentions:[{id:'ou_peer'},{id:{open_id:'ou_other'}}],body:{content:JSON.stringify({text:'请评审 '+subject})}};
  const messages=new Map([[source.message_id,source],[invitation.message_id,invitation]]);
  const record={app:'cli_app',chat:'oc_original',message:'om_source',source_chat:'oc_group',source_root:'om_old_root',
    sender:'ou_peer',body:sourceText,partial:0,target_remote_root:'om_new_root'};
  const options={transport:{getMessage:async id=>structuredClone(messages.get(id))},config,record,
    invitationId:'om_invitation',targetChat:'oc_group',targetSubject:subject,canAccess:()=>true,sinceFor:()=>0};
  return {source,invitation,messages,record,options};
}
function bound(f,snapshot){
  const e=snapshot.event;
  return {...f.record,source_message:e.id,source_parent:e.parent,source_created:e.created,sender_type:e.senderType,
    owner:config.owner,event_hash:snapshot.eventHash,body_hash:snapshot.bodyHash,target_hash:snapshot.targetHash};
}

test('fresh source and a native-mentioned nested invitation bind the actual topic without inventing provenance',async()=>{
  const f=fixture(),result=await readReassignmentPlatform(f.options);
  assert.equal(result.event.root,'om_old_root');assert.equal(result.event.parent,'om_old_root');
  assert.equal(result.event.chat,'oc_group');assert.equal(result.event.sender,'ou_peer');
  assert.equal(result.event.mentioned,true);assert.equal(result.conclusion.text,sourceText);
  assert.equal(result.eventHash,reassignmentEventHash(result.event));assert.equal(result.bodyHash,reassignmentBodyHash(sourceText));
  assert.equal(result.partial,false);
  const again=await verifyReassignmentPlatform({...f.options,record:bound(f,result)});
  assert.deepEqual(again,result);
});

test('a missing platform root uses its verified exact parent, retaining the actual parent',async()=>{
  const f=fixture();f.source.root_id=null;
  f.invitation.root_id=null;
  const result=await readReassignmentPlatform(f.options);
  assert.equal(result.event.root,'om_old_root');assert.equal(result.event.parent,'om_old_root');
  assert.deepEqual(await verifyReassignmentPlatform({...f.options,record:bound(f,result)}),result);
});

test('only visible card content is passed onward; folded tool details remain private',async()=>{
  const f=fixture();f.source.msg_type='interactive';
  f.source.body.content=JSON.stringify({elements:[{tag:'markdown',content:sourceText},
    {tag:'collapsible_panel',elements:[{tag:'markdown',content:'private tool details'}]}]});
  const snapshot=await readReassignmentPlatform(f.options);
  assert.equal(snapshot.conclusion.text,sourceText);
  assert.ok(!JSON.stringify(snapshot).includes('private tool details'));
});

test('changed source text, sender, source root, parent or deletion fails closed',async()=>{
  for(const change of [
    f=>{f.source.body.content=JSON.stringify({text:'PR #124 已修改'});},
    f=>{f.source.sender.open_bot_id='ou_other';},
    f=>{f.source.root_id='om_other';},
    f=>{f.source.parent_id='om_other';},
    f=>{f.source.deleted=true;},
  ]){
    const f=fixture(),snapshot=await readReassignmentPlatform(f.options);change(f);
    await assert.rejects(verifyReassignmentPlatform({...f.options,record:bound(f,snapshot)}),{code:'REASSIGN_PLATFORM_STALE'});
  }
});

test('target invitation must remain in the same enabled group, name the same subject and natively mention the source',async()=>{
  for(const change of [
    f=>{f.invitation.chat_id='oc_other';},
    f=>{f.invitation.root_id='om_other';},
    f=>{f.invitation.sender.open_bot_id='ou_other';},
    f=>{f.invitation.sender.id='cli_other';},
    f=>{f.invitation.mentions=[{id:'ou_other'}];},
    f=>{f.invitation.body.content=JSON.stringify({text:'请评审 https://github.com/example/project/pull/121'});},
    f=>{f.invitation.updated=true;f.invitation.update_time='1800000000001';},
    f=>{f.invitation.deleted=true;},
  ]){
    const f=fixture(),snapshot=await readReassignmentPlatform(f.options);change(f);
    await assert.rejects(verifyReassignmentPlatform({...f.options,record:bound(f,snapshot)}),{code:'REASSIGN_PLATFORM_STALE'});
  }
});

test('an unverified source, different declared subject, partial source or inactive group never enters the model',async()=>{
  for(const change of [
    f=>{f.record.body='伪造的评审';},
    f=>{f.record.partial=1;},
    f=>{f.options.targetChat='oc_other';},
    f=>{f.options.targetSubject='https://github.com/example/project/pull/121';},
    f=>{f.options.canAccess=()=>false;},
    f=>{delete f.options.canAccess;},
    f=>{delete f.options.sinceFor;},
    f=>{f.options.sinceFor=()=>1800000000001;},
    f=>{f.options.sinceFor=()=>1800000000000;},
  ]){
    const f=fixture();change(f);
    await assert.rejects(readReassignmentPlatform(f.options),{code:'REASSIGN_PLATFORM_STALE'});
  }
});

test('temporary platform failure is distinguishable from a deleted source; no raw error is exposed',async()=>{
  for(const [platformCode,expected] of [['NETWORK','REASSIGN_PLATFORM_UNAVAILABLE'],['MESSAGE_DELETED','REASSIGN_PLATFORM_STALE']]){
    const f=fixture();f.options.transport.getMessage=async()=>{throw Object.assign(Error('private message body'),{code:platformCode});};
    await assert.rejects(readReassignmentPlatform(f.options),error=>error.code===expected&&!error.message.includes('private'));
  }
});

test('a group disabled while platform reads are in flight prevents a successful snapshot',async()=>{
  const f=fixture();let active=true;
  f.options.canAccess=()=>active;
  f.options.transport.getMessage=async id=>{active=false;return structuredClone(f.messages.get(id));};
  await assert.rejects(readReassignmentPlatform(f.options),{code:'REASSIGN_PLATFORM_STALE'});
});

test('a group removed and re-enabled while platform reads are in flight invalidates old evidence',async()=>{
  const f=fixture();let since=0;
  f.options.sinceFor=()=>since;
  f.options.transport.getMessage=async id=>{since=1799999999999;return structuredClone(f.messages.get(id));};
  await assert.rejects(readReassignmentPlatform(f.options),{code:'REASSIGN_PLATFORM_STALE'});
});
