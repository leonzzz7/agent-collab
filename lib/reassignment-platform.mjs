import {createHash} from 'node:crypto';
import {publicConclusion} from './cross-group.mjs';
import {normalizeSubject,subjectOf} from './task-subject.mjs';

const messageId=value=>typeof value==='string'&&/^om_[\w-]+$/.test(value);
const chatId=value=>typeof value==='string'&&/^oc_[\w-]+$/.test(value);
const personId=value=>typeof value==='string'&&/^ou_[\w-]+$/.test(value);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=()=>Object.assign(Error('跨话题结果的来源或目标邀请已变化，未继续处理'),{code:'REASSIGN_PLATFORM_STALE'});
const unavailable=()=>Object.assign(Error('跨话题结果暂时无法核验，未继续处理'),{code:'REASSIGN_PLATFORM_UNAVAILABLE'});
const mentions=raw=>Array.isArray(raw.mentions)?raw.mentions.map(item=>typeof item?.id==='string'?item.id:item?.id?.open_id).filter(personId):[];
const actualSender=raw=>['app','bot'].includes(raw.sender?.sender_type)
  ?{sender:raw.sender?.open_bot_id,type:'app'}:{sender:raw.sender?.id,type:raw.sender?.sender_type};

// Hash only immutable source metadata; public content has its own hash.
export const reassignmentEventHash=event=>digest([event.app,event.chat,event.id,event.root,event.parent,
  event.created,event.sender,event.senderType]);
export const reassignmentBodyHash=text=>digest(text);

function invitationFingerprint(app,raw,text){
  const sender=actualSender(raw);
  return digest([app,raw.chat_id,raw.message_id,raw.root_id||null,raw.parent_id||null,
    Number(raw.create_time),sender.sender,sender.type,raw.sender?.id||null,[...new Set(mentions(raw))].sort(),
    raw.msg_type,text,raw.update_time==null?null:String(raw.update_time),raw.updated===true,!!raw.deleted]);
}

// Re-read the exact platform messages; stored chat text is not source proof.
export async function readReassignmentPlatform({transport,config,record,invitationId,targetChat,targetSubject,canAccess,sinceFor}={}){
  const sourceId=record?.source_message||record?.message,sourceChat=record?.source_chat;
  if(!transport?.getMessage||typeof canAccess!=='function'||typeof sinceFor!=='function'||!config||!record||record.app!==config.appId
    ||!/^cli_[\w-]+$/.test(config.appId||'')||!personId(config.botId)||!personId(config.owner)
    ||(record.owner&&record.owner!==config.owner)||!chatId(sourceChat)||!chatId(targetChat)||sourceChat!==targetChat
    ||!messageId(sourceId)||!messageId(record.source_root)||!personId(record.sender)||record.sender===config.botId
    ||!messageId(invitationId)||!messageId(record.target_remote_root||invitationId))throw fail();
  const subject=normalizeSubject(targetSubject);
  if(!subject)throw fail();
  const epoch=chat=>{try{const since=sinceFor(chat);return canAccess(chat)===true&&Number.isSafeInteger(since)&&since>=0?since:null;}catch{return null;}};
  const sourceSince=epoch(sourceChat),targetSince=epoch(targetChat);
  if(sourceSince===null||targetSince===null)throw fail();
  const active=()=>epoch(sourceChat)===sourceSince&&epoch(targetChat)===targetSince;
  let source,target;
  try{[source,target]=await Promise.all([transport.getMessage(sourceId),transport.getMessage(invitationId)]);}
  catch(error){if(error?.code==='MESSAGE_DELETED')throw fail();throw unavailable();}
  if(!active())throw fail();
  const sourceSender=actualSender(source||{}),targetSender=actualSender(target||{});
  const sourceRoot=source?.root_id||source?.parent_id||null;
  const targetRoot=target?.root_id||target?.parent_id||target?.message_id||null;
  const sourceTime=Number(source?.create_time),targetTime=Number(target?.create_time);
  if(!source||source.deleted||source.message_id!==sourceId||source.chat_id!==sourceChat
    ||sourceRoot!==record.source_root||!['user','app'].includes(sourceSender.type)||sourceSender.sender!==record.sender
    ||(record.sender_type&&record.sender_type!==sourceSender.type)||!Number.isSafeInteger(sourceTime)||sourceTime<=0||sourceTime<sourceSince
    ||!target||target.deleted||target.message_id!==invitationId||target.chat_id!==targetChat
    ||targetRoot!==(record.target_remote_root||invitationId)||targetSender.type!=='app'||targetSender.sender!==config.botId
    ||target.sender?.id!==config.appId||!mentions(target).includes(record.sender)||!Number.isSafeInteger(targetTime)||targetTime<=0||targetTime<targetSince
    ||targetTime>sourceTime)
    throw fail();
  const event={app:config.appId,chat:sourceChat,id:sourceId,root:sourceRoot,parent:source.parent_id||null,
    created:sourceTime,sender:sourceSender.sender,senderType:sourceSender.type,chatType:'group',
    mentioned:mentions(source).includes(config.botId)};
  if((record.source_parent!==undefined&&record.source_parent!==event.parent)
    ||(record.source_created!==undefined&&Number(record.source_created)!==event.created))throw fail();
  let conclusion,invitation;
  try{
    conclusion=await publicConclusion({getMessage:async()=>source},event);
    invitation=await publicConclusion({getMessage:async()=>target},{id:invitationId,chat:targetChat,sender:config.botId,senderType:'app'});
  }catch{throw fail();}
  if(!active()||!conclusion.text||conclusion.partial||invitation.partial
    ||subjectOf(invitation.text,{knownSubjects:[subject]}).subject!==subject
    ||subjectOf(conclusion.text,{knownSubjects:[subject]}).subject!==subject
    ||(record.body!==undefined&&record.body!==conclusion.text)
    ||(record.partial!==undefined&&Boolean(record.partial)!==conclusion.partial))throw fail();
  return {event,conclusion,eventHash:reassignmentEventHash(event),bodyHash:reassignmentBodyHash(conclusion.text),
    targetHash:invitationFingerprint(config.appId,target,invitation.text),targetCreated:targetTime,text:conclusion.text,partial:conclusion.partial};
}

// Used immediately before the model call and before final delivery.
export async function verifyReassignmentPlatform(options={}){
  const {record}=options;
  if(!record||![record.event_hash,record.body_hash,record.target_hash].every(value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)))throw fail();
  const result=await readReassignmentPlatform(options);
  if(result.eventHash!==record.event_hash||result.bodyHash!==record.body_hash||result.targetHash!==record.target_hash
    ||result.partial!==Boolean(record.partial))throw fail();
  return result;
}
