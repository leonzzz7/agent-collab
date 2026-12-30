#!/usr/bin/env node
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {homedir} from 'node:os';
import {Store} from './lib/store.mjs';
import {home,readConfig,safeProject,saveConfig} from './lib/config.mjs';
import {startTaskApi} from './lib/local-api.mjs';
import {GroupRegistry,databasePath,validChat} from './lib/group-registry.mjs';
import {codexEnvironment,codexConfigArgs} from './lib/codex-environment.mjs';
import {lock} from './lib/service-lock.mjs';

const here=dirname(fileURLToPath(import.meta.url));
const [cmd,...args]=process.argv.slice(2);
const db=(options)=>new Store(join(home(),'state.sqlite'),options);
function groupCommand(config) {
  if(args.includes('--private')){
    if(!config.privateChatId)throw Error('尚未收到安装者的普通私聊消息');
    return {config:{...config,chatId:config.privateChatId,chatType:'p2p'},store:new Store(join(home(),'private','state.sqlite')),operation:args[0]};
  }
  if(!config.chatIds)return {config,store:db(),operation:args[0]};
  const index=args.indexOf('--chat'),chat=index===-1?config.chatId:args[index+1];
  if(!validChat(chat)||new GroupRegistry(home(),config).get(chat)?.status!=='active')throw Error('请用 --chat 指定已启用的群');
  return {config:{...config,chatId:chat},store:new Store(databasePath(home(),config.chatId,chat)),operation:args[0]};
}
async function stdin(){let s='';for await(const c of process.stdin){s+=c;if(s.length>65536)throw Error('输入过大');}return JSON.parse(s);}
function installService(){
  if(process.platform!=='darwin')throw Error('当前后台安装器仅完成 macOS；其他平台尚待验收');
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const folder=join(homedir(),'Library/LaunchAgents');mkdirSync(folder,{recursive:true});mkdirSync(home(),{recursive:true,mode:0o700});
  const label=process.env.AGENT_COLLAB_SERVICE_LABEL||'ai.ikigen.agent-collab';
  if(!/^ai\.ikigen\.agent-collab(?:\.[a-z0-9-]+)?$/.test(label))throw Error('无效服务名称');
  const file=join(folder,label+'.plist');
  if(existsSync(file))throw Error('已有后台服务文件，未覆盖；请核对原配置');
  const domain=`gui/${process.getuid()}`;
  const check=spawnSync('launchctl',['print',`${domain}/${label}`],{stdio:'ignore'});
  if(check.status===0)throw Error('后台服务已安装；未替换运行进程或配置，请先核对现有版本');
  const xml=`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${esc(label)}</string><key>ProgramArguments</key><array><string>${esc(process.execPath)}</string><string>${esc(join(here,'cli.mjs'))}</string><string>start</string></array><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>30</integer><key>EnvironmentVariables</key><dict><key>PATH</key><string>${esc(process.env.PATH)}</string><key>AGENT_COLLAB_HOME</key><string>${esc(home())}</string></dict><key>StandardOutPath</key><string>${esc(join(home(),'service.log'))}</string><key>StandardErrorPath</key><string>${esc(join(home(),'service-error.log'))}</string></dict></plist>`;
  writeFileSync(file,xml,{mode:0o600});
  const r=spawnSync('launchctl',['bootstrap',domain,file],{encoding:'utf8'});
  if(r.status!==0)throw Error('后台服务注册失败，请查看本机系统日志');
  console.log('后台服务已注册；请用 doctor 检查，并在群中验证收发。注册不等于验收成功。');
}

async function main(){
  if(cmd==='mcp'){await (await import('./lib/mcp.mjs')).mcp();return;}
  if(cmd==='setup'){await (await import('./lib/setup.mjs')).setup();return;}
  if(cmd==='consult'){
    if(!process.env.AGENT_COLLAB_URL?.startsWith('http://127.0.0.1:')||!process.env.AGENT_COLLAB_TOKEN)throw Error('当前会话未绑定协作服务');
    if(!['open','revise','status'].includes(args[0]))throw Error('未知咨询操作');
    const body=args[0]==='status'?{}:await stdin();
    const r=await fetch(process.env.AGENT_COLLAB_URL+'/consult/'+args[0],{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env.AGENT_COLLAB_TOKEN},body:JSON.stringify(body)});
    const data=await r.json();console.log(JSON.stringify(data));if(!data.ok)process.exitCode=1;return;
  }
  if(cmd==='doctor'){
    const c=readConfig();const checks={configured:true,node:process.versions.node,project:c.project};
    for(const runtime of ['codex','claude']){
      const bin=c[runtime+'Bin']||runtime;
      const installed=spawnSync(bin,['--version'],{encoding:'utf8',timeout:10000}).status===0;
      const authenticated=installed && spawnSync(bin,runtime==='codex'?[...codexConfigArgs(c),'login','status']:['auth','status'],{encoding:'utf8',timeout:15000,...(runtime==='codex'?{env:codexEnvironment(c)}:{})}).status===0;
      checks[runtime]={installed,authenticated};
    }
    if(c.runtime==='codex'){
      checks.bridge=await (await import('./lib/codex-bridge.mjs')).bridgeDoctor(c);
      checks.bridge.isolatedState=!!c.codexHome;
    }
    try{
      const {Feishu}=await import('./lib/feishu.mjs');const f=new Feishu(c);
      const bot=await Feishu.discover(c.appId,c.appSecret);
      const identityMatched=bot.botId===c.botId;
      const groups=c.chatIds?new GroupRegistry(home(),c).entries().filter(([,v])=>v.status==='active').map(([id])=>id):[c.chatId];
      checks.groups=[];
      const {readAlertPolicy}=await import('./lib/alert-duty.mjs');
      for(const chat of groups){
        const roster=await f.bots(chat);
        await f.history(chat,{limit:1});
        const s=new Store(databasePath(home(),c.chatId,chat),{readOnly:true});
        try{
          const duty=c.chatIds&&readAlertPolicy(home(),{...c,chatId:chat});
          checks.groups.push({chat,ready:roster.some(b=>b.bot_id===c.botId),historyReadable:true,
            alertDuty:duty?{sourcesVerified:duty.sources.every(source=>roster.some(b=>b.bot_id===source.botId)),
              journalConfigured:duty.logs?.enabled===true,codeConfigured:!!duty.code?.project,
              independentAnalysis:duty.analysis?.enabled===true,
              pending:s.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='alert_incidents'")
                ?s.one('SELECT COUNT(*) n FROM alert_incidents WHERE pending=1').n:null}:null,
            uncertain:s.one("SELECT COUNT(*) n FROM jobs WHERE state='uncertain'").n,
            failedDeliveries:s.one("SELECT COUNT(*) n FROM outbox WHERE state='failed'").n,
            reactionErrors:s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='job_reactions'")
              ?s.one("SELECT COUNT(*) n FROM job_reactions WHERE error IS NOT NULL AND settled=0").n:null,
            messageGap:!!s.one("SELECT value FROM meta WHERE key='sync:error'")});
        }finally{s.close();}
      }
      checks.feishu={ready:identityMatched&&groups.length>0&&checks.groups.every(group=>group.ready),identityMatched,
        memberDirectory:true,historyReadable:true,eventDeliveryVerified:false};
      checks.privateInbox={enabled:!!c.chatIds,ownerOnly:true,bound:!!c.privateChatId,eventDeliveryVerified:false};
      if(c.privateChatId){
        try{
          await f.history(c.privateChatId,{limit:1});
          const s=new Store(join(home(),'private','state.sqlite'),{readOnly:true});
          try{
            Object.assign(checks.privateInbox,{historyReadable:true,
              uncertain:s.one("SELECT COUNT(*) n FROM jobs WHERE state='uncertain'").n,
              failedDeliveries:s.one("SELECT COUNT(*) n FROM outbox WHERE state='failed'").n,
              reactionErrors:s.one("SELECT name FROM sqlite_master WHERE type='table' AND name='job_reactions'")
                ?s.one("SELECT COUNT(*) n FROM job_reactions WHERE error IS NOT NULL AND settled=0").n:null,
              messageGap:!!s.one("SELECT value FROM meta WHERE key='sync:error'")});
          }finally{s.close();}
        }catch{Object.assign(checks.privateInbox,{historyReadable:false,error:'私聊补收或独立存储不可用'});}
      }
      try{
        const announcements=await Promise.all(groups.map(chat=>f.announcement(chat)));
        checks.announcement={ready:groups.length>0,groups:announcements.length};
      }catch{checks.announcement={ready:false,error:'请核对已启用群的公告读取权限'};}
    }catch{checks.feishu={ready:false,error:'请核对机器人身份、入群状态、群成员与历史读取权限；凭据未输出'};}
    console.log(JSON.stringify(checks,null,2));if(!checks[c.runtime].authenticated || !checks.feishu.ready || checks.announcement?.ready===false || checks.privateInbox?.historyReadable===false || (c.runtime==='codex'&&!checks.bridge.ready))process.exitCode=1;return;
  }
  if(cmd==='install-service'){readConfig();installService();return;}
  if(cmd==='task'){
    const {config:c,store:s}=groupCommand(readConfig());try {
      if(args[0]==='new'){
        const input=await stdin();const task=s.createTask({title:input.title,project:safeProject(c,input.project||c.project),runtime:c.runtime,owner:c.owner});
        s.queue(task.id,'execute',{request:input.request||input.title});console.log(JSON.stringify(task));
      }else if(args[0]==='list')console.log(JSON.stringify(s.all('SELECT id,title,state,runtime FROM tasks')));
      else throw Error('task new 从 stdin 读取 {title,request}；task list 查看任务');
    }finally{s.close();}return;
  }
  if(cmd==='protocol-card'&&['verify','probe'].includes(args[0])){
    const {config:c,store:s}=groupCommand(readConfig());
    try{
      const {Feishu}=await import('./lib/feishu.mjs');
      const transport=new Feishu(c);
      if(args[0]==='probe'){
        const {sendProtocolCardProbe}=await import('./lib/protocol-probe.mjs');
        const result=await sendProtocolCardProbe({store:s,config:c,transport,task:args[1],peer:args[2]});
        console.log(JSON.stringify(result));
      }else{
        const {verifyProtocolCardEvidence}=await import('./lib/protocol-cards.mjs');
        const evidence=await verifyProtocolCardEvidence({store:s,config:c,transport,task:args[1],requestId:args[2],responseId:args[3]});
        console.log(JSON.stringify({verified:true,chat:evidence.chat,peer:evidence.peer,request:evidence.request,response:evidence.response}));
      }
    }finally{s.close();}return;
  }
  if(cmd==='topic'){
    if(args[0]==='reassign-result'){
      const value=await stdin();
      if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='message,targetTask')
        throw Error('请提供来源消息和目标任务');
      const c=readConfig(),{Feishu}=await import('./lib/feishu.mjs');
      const {reassignByOwner}=await import('./lib/reassignment-entry.mjs');
      const requestId=`local-${value.message}-${value.targetTask}`;
      console.log(JSON.stringify(await reassignByOwner({root:home(),config:c,transport:new Feishu(c),
        message:value.message,targetTask:value.targetTask,requestId})));
      return;
    }
    const {config:c,store:s}=groupCommand(readConfig());
    try{
      const {Conversations}=await import('./lib/conversations.mjs'),topics=new Conversations(s,c);
      if(args[0]==='start')console.log(JSON.stringify(topics.localStart(await stdin())));
      else if(args[0]==='reply')console.log(JSON.stringify(topics.localFollow(await stdin())));
      else if(args[0]==='status')console.log(JSON.stringify(topics.localStatus(args[1])));
      else if(args[0]==='members')console.log(JSON.stringify(topics.roles()));
      else throw Error('topic start/reply 从 stdin 读取 JSON；status TASK；members 查看群内名录');
    }finally{s.close();}return;
  }
  if(cmd==='start'){
    const c=readConfig(),unlock=lock(home());
    const {Feishu}=await import('./lib/feishu.mjs');
    if(c.chatIds){
      const {GroupRouter}=await import('./lib/group-router.mjs');
      const router=new GroupRouter({config:c,root:home(),transport:new Feishu(c),saveConfig,
        onError:name=>console.error(`后台 ${name} 未完成；请检查本机诊断。`)});
      let stopping=false;
      const stop=async()=>{if(stopping)return;stopping=true;await router.stop();unlock();process.exit(0);};
      process.on('SIGINT',stop);process.on('SIGTERM',stop);
      await router.start();
      if(!stopping)console.log('Baymax 多群协作调度已启动。');
      return;
    }
    const s=db();
    const {Service}=await import('./lib/service.mjs');
    const f=new Feishu(c),service=new Service(s,f,c);service.persistConfig=saveConfig;service.api=await startTaskApi(s,c);
    service.confirmations.interruptNative();const recovered=s.recover();if(recovered)console.log(`有 ${recovered} 个中断运行需要核对，未自动重试。`);
    const {startBackground}=await import('./lib/background.mjs');
    const stopBackground=startBackground(service,f,{onError:name=>console.error(`后台 ${name} 失败，状态已保留；请检查本机诊断。`)});
    const stop=()=>{stopBackground();for(const ctrl of service.active.values())ctrl.abort();f.ws?.close();service.api.server.close();unlock();process.exit(0);};
    process.on('SIGINT',stop);process.on('SIGTERM',stop);process.on('exit',unlock);
    console.log('协作调度已启动；长连接与历史补收独立运行，连接状态以实际回执为准。');return;
  }
  console.log('Agent Collab alpha\nsetup · 本机配置向导\ndoctor · 检查环境\ninstall-service · macOS 后台自启动\nstart · 前台运行\ntopic start/reply/status/members/reassign-result · 本机主动协作\ntask new/list · 旧版任务\nconsult open/revise/status · 供受管 Agent 使用');
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
