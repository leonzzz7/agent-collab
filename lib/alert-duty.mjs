import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {parseAlerts} from './alert-parser.mjs';
import {collectEvidence} from './alert-evidence.mjs';
import {collectDetail} from './alert-detail.mjs';
import {collectLogs} from './alert-logs.mjs';
import {collectCode} from './alert-code.mjs';
import {diagnose} from './alert-diagnosis.mjs';
import {analyzeAlerts,renderAssessment} from './alert-analysis.mjs';
import {initialChecks,runChecks,verdict} from './alert-checks.mjs';

export function readAlertPolicy(root,c,onError=()=>{}){
  if(c.chatType==='p2p'||c.chatId===c.privateChatId)return null;
  try{
    const file=join(root,'alert-duty.json'),stat=lstatSync(file);
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600||stat.size>65536)throw Error();
    const data=JSON.parse(readFileSync(file,'utf8'));
    if(data.appId!==c.appId||data.owner!==c.owner)throw Error();
    const p=data.groups?.[c.chatId];
    if(!p)return null;
    if(!Number.isSafeInteger(p.since)||p.since<=0||!Array.isArray(p.sources)||!p.sources.length||
      !p.sources.every(s=>/^cli_[\w-]+$/.test(s.appId)&&/^ou_[\w-]+$/.test(s.botId)
        &&s.appId!==c.appId&&s.botId!==c.botId&&s.botId!==c.owner)||
      !/^https:\/\/[a-z0-9.-]+$/i.test(p.origin))throw Error();
    return {...p,since:Math.max(p.since,c.since||0)};
  }catch(error){
    if(error.code!=='ENOENT')onError('告警值班配置无效，已停用');
    return null;
  }
}

const messageId=id=>/^om_[\w-]+$/.test(id||'');
const maxAge=30*60_000;
const rank={warning:1,critical:2,recovery:3};

export async function investigate(alert,policy,signal,batch=[alert]){
  const codeAndLogs=async()=>{
    const {rows,revision}=await collectLogs(alert,policy.logs,{signal});
    if(!policy.code)return rows;
    const code=await collectCode(batch,{...policy.code,revision},{signal})
      .catch(()=>[{label:'代码缺口',value:'核对失败'}]);
    return [...rows,...code];
  };
  const checks=await Promise.allSettled([
    collectDetail(alert,{...policy.detail,origin:policy.origin},{signal}),
    collectEvidence(alert,policy.cloud,{signal}),
    codeAndLogs(),
  ]);
  signal?.throwIfAborted();
  return checks.flatMap((r,i)=>r.status==='fulfilled'?r.value:[{label:['应用探针','云监控','生产日志与代码'][i],value:'未能核实'}]);
}

// Per-group SQLite is the queue. A pending row can only run fixed read-only
// probes; its transition and the idempotent outbox insert commit together.
export class AlertDuty {
  constructor(store,transport,config,policy,inspect=investigate,analyze=analyzeAlerts){
    Object.assign(this,{store,transport,config,policy,inspect,analyze,check:runChecks});
    this.controller=new AbortController();
    this.sources=policy.sources.map(s=>({...s,key:createHash('sha256')
      .update(JSON.stringify([config.appId,config.owner,config.chatId,policy.since,s.appId,s.botId])).digest('hex')}));
    store.run(`CREATE TABLE IF NOT EXISTS alert_incidents(
      source TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,root TEXT NOT NULL,
      message TEXT NOT NULL,created INTEGER NOT NULL,stage TEXT NOT NULL,severity TEXT NOT NULL,
      rule TEXT NOT NULL,pending INTEGER NOT NULL,notified INTEGER NOT NULL DEFAULT 0,
      output TEXT,PRIMARY KEY(source,kind,id))`);
    store.run('CREATE INDEX IF NOT EXISTS pending_alerts ON alert_incidents(pending,created)');
    store.run('UPDATE alert_incidents SET pending=0 WHERE pending=1 AND (created<? OR source NOT IN (SELECT value FROM json_each(?)))',
      Date.now()-maxAge,JSON.stringify(this.sources.map(s=>s.key)));
  }
  stop(){this.controller.abort();}
  matches(e){
    return e.app===this.config.appId&&e.chat===this.config.chatId&&e.chatType!=='p2p'
      &&e.senderType==='app'&&this.sources.some(s=>e.sender===s.appId||e.sender===s.botId);
  }
  async receive(e){
    const {store:s,config:c,policy:p,controller:{signal}}=this;
    if(signal.aborted||!this.matches(e)||!messageId(e.id)||
      s.one('SELECT 1 FROM messages WHERE app=? AND id=?',c.appId,e.id))return;
    if(e.created&&e.created<p.since)return;
    // Even a live event is only a hint. Verify both identifiers and the full
    // original body through this application's authenticated Feishu client.
    const raw=await this.transport.getMessage(e.id);
    if(signal.aborted||raw.deleted||raw.message_id!==e.id||raw.chat_id!==c.chatId||
       !['app','bot'].includes(raw.sender?.sender_type)||!['text','interactive'].includes(raw.msg_type))return;
    const source=this.sources.find(x=>x.appId===raw.sender.id&&x.botId===raw.sender.open_bot_id
      &&[x.appId,x.botId].includes(e.sender));
    const event=this.transport.fromHistory(raw),root=raw.root_id||raw.message_id;
    if(!source||!event||event.sender!==source.botId||!messageId(root)||!Number.isSafeInteger(event.created)
      ||event.created<p.since||event.created>Date.now()+60000)return;
    const alerts=event.contentPartial?[]:parseAlerts(event.text,event.created,p);
    return s.tx(()=>{
      if(!s.run('INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?,?)',c.appId,e.id,c.chatId,null,source.botId,'',event.created).changes)return;
      let accepted=0;
      for(const a of alerts){
        const old=s.one('SELECT * FROM alert_incidents WHERE source=? AND kind=? AND id=?',source.key,a.kind,a.id);
        if(old&&(old.severity==='recovery'||old.created>a.created||rank[old.severity]>=rank[a.severity]))continue;
        const recovery=a.severity==='recovery';
        if(!recovery&&a.created<Date.now()-maxAge)continue;
        // A batched card that has not left the outbox may contain this
        // superseded incident. Rebuild it for the still-open siblings only.
        if(old?.output&&s.run("UPDATE outbox SET state='cancelled' WHERE id=? AND state='pending' AND attempts=0",old.output).changes){
          s.run('UPDATE alert_incidents SET pending=1,output=NULL,notified=0 WHERE output=?',old.output);
        }
        // A recovery arriving first is a tombstone, not a new investigation.
        const pending=Number((!recovery||!!old)&&a.created>=Date.now()-maxAge);
        s.run(`INSERT INTO alert_incidents(source,kind,id,root,message,created,stage,severity,rule,pending)
          VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,kind,id) DO UPDATE SET
          message=excluded.message,created=excluded.created,stage=excluded.stage,severity=excluded.severity,
          rule=excluded.rule,pending=excluded.pending,output=NULL`,source.key,a.kind,a.id,old?.root||root,
          e.id,a.created,a.stage,a.severity,recovery&&old?old.rule:a.rule,pending);
        accepted+=pending;
      }
      return {alerts:accepted};
    });
  }
  pending(){
    return !this.controller.signal.aborted&&!this.busy&&!!this.store.one('SELECT 1 FROM alert_incidents WHERE pending=1 LIMIT 1');
  }
  canSend(out){
    return !this.controller.signal.aborted&&out.chat===this.config.chatId&&messageId(out.root)
      &&this.sources.some(s=>s.key===out.alert_source)
      &&!!this.store.one('SELECT 1 FROM alert_incidents WHERE source=? AND root=? AND output=?',
        out.alert_source,out.root,out.id);
  }
  async process(){
    if(!this.pending())return;
    this.busy=true;
    const {store:s,config:c,controller:{signal}}=this;
    try{
      const first=s.one('SELECT * FROM alert_incidents WHERE pending=1 ORDER BY created,rowid LIMIT 1');
      const current=()=>s.all('SELECT * FROM alert_incidents WHERE pending=1 AND source=? AND message=? AND root=? ORDER BY rowid',
        first.source,first.message,first.root);
      const recovery=first.severity==='recovery';
      const batch=current();
      let rows=[];
      if(!recovery){
        try{rows=await this.inspect(first,this.policy,signal,batch);}
        catch{rows=[{label:'只读取证',value:'未能核实'}];}
      }
      // A message is immutable. Rows can only leave this batch. If a partial
      // recovery arrives, gather fresh evidence for the survivors next tick.
      if(signal.aborted||current().length!==batch.length)return;
      const stale=()=>signal.aborted||current().length!==batch.length;
      let result;
      if(!recovery){
        first.simulated=first.id.startsWith('sim-');
        if(first.simulated)rows.push({label:'告警来源',value:'指定群内的模拟告警，没有真实故障声明，采样仅作对照'});
        const done=new Set();
        const extend=async names=>{
          const fresh=[...new Set(names)].filter(name=>!done.has(name));
          if(!fresh.length)return false;
          fresh.forEach(name=>done.add(name));
          rows.push(...await this.check(first,this.policy,fresh,signal));
          return true;
        };
        await extend(initialChecks(batch,rows));
        if(stale())return;
        if(this.policy.analysis?.enabled===true){
          try{
            let assessment=await this.analyze(batch,rows,c,signal);
            if(stale())return;
            if(await extend(assessment.checks||[])){
              if(stale())return;
              assessment=await this.analyze(batch,rows,c,signal);
              if(assessment.checks?.length)throw Error('补查轮已结束');
            }
            result=renderAssessment(batch,rows,assessment);
          }catch{ /* Keep the completed read-only checks in the fallback. */ }
        }
        if(!result){
          result=diagnose(batch,rows);
          if(this.policy.analysis?.enabled===true)
            result.body='独立分析不可用，以下为规则排查结果。\n'+result.body;
          result.uncertain=true;
          // A utilization spike alone is not a concrete change request.
          if(first.kind==='cloud')result.needsFix=false;
        }
        result=verdict(batch,rows,result,c);
      }else result=diagnose(batch,rows);
      if(signal.aborted||current().length!==batch.length)return;
      const ask=result.needsFix&&batch.some(a=>!a.notified);
      let member=false;
      if(ask)try{member=await this.transport.ownerMember(c.chatId,c.owner)===true;}catch{}
      if(signal.aborted)return;
      s.tx(()=>{
        // Recompute after I/O: a concurrent recovery or escalation wins.
        const remaining=current();
        if(remaining.length!==batch.length)return;
        const {body,needsFix}=result;
        const confirm=needsFix&&remaining.some(a=>!a.notified);
        const mention=confirm&&member;
        const warm=c.replyTone==='baymax';
        const request=mention?(warm?'\n\n如果同意，请在这个话题 @我，告诉我可以执行哪一步、范围有多大。':'\n\n尚未执行修复。请在本话题 @我确认具体操作和范围。'):
          confirm?(warm?'\n\n我还没能确认负责人是否在群里，修复会等负责人确认后再进行。':'\n\n需要负责人确认修复，暂未核实负责人在群内。'):'';
        const quiet=warm&&(needsFix||batch.some(a=>a.severity==='critical')||result.uncertain);
        const suffix=quiet?'':warm&&recovery?' ( ●ᵕ●)':' (●—●)';
        const out=s.send(c.chatId,first.root,body+request+suffix);
        s.run('UPDATE outbox SET alert_source=?,owner_report=? WHERE id=?',first.source,Number(mention),out);
        s.run(`UPDATE alert_incidents SET pending=0,output=?,notified=MAX(notified,?)
          WHERE source=? AND message=? AND root=? AND pending=1`,out,Number(mention),first.source,first.message,first.root);
      });
    }finally{this.busy=false;}
  }
}
