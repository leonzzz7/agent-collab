import { homedir } from 'node:os';
import { resolve,join,isAbsolute } from 'node:path';
import { readFileSync,writeFileSync,mkdirSync,chmodSync,realpathSync,statSync,renameSync } from 'node:fs';
export const home=()=>process.env.AGENT_COLLAB_HOME||join(homedir(),'.agent-collab');
export function validate(c) {
  for(const [key,prefix] of [['appId','cli_'],['botId','ou_'],['chatId','oc_'],['owner','ou_']])if(!c[key]?.startsWith(prefix))throw Error(`请填写有效 ${key}`);
  if(typeof c.appSecret!=='string'||c.appSecret.length<8)throw Error('请填写 App Secret');
  if(c.replyTone!==undefined&&!['default','baymax'].includes(c.replyTone))throw Error('无效 replyTone');
  if(c.privateChatId!==undefined&&!/^oc_[a-zA-Z0-9_-]+$/.test(c.privateChatId))throw Error('无效 privateChatId');
  if(c.privateSince!==undefined&&(!Number.isSafeInteger(c.privateSince)||c.privateSince<=0))throw Error('无效 privateSince');
  if(c.privateChatId&&!c.privateSince)throw Error('私聊绑定缺少启用时间');
  if(c.botMessageSince!==undefined&&(!Number.isSafeInteger(c.botMessageSince)||c.botMessageSince<=0))throw Error('无效 botMessageSince');
  if(c.codexHome!==undefined&&(!isAbsolute(c.codexHome)||!statSync(c.codexHome).isDirectory()))throw Error('无效 Codex 独立目录');
  if(c.executionMode!==undefined&&!['inherit','owner-autonomy','reviewed-autonomy'].includes(c.executionMode))throw Error('无效 executionMode');
  if(!['codex','claude'].includes(c.runtime))throw Error('请选择 Codex 或 Claude');
  if(!isAbsolute(c.project)||!statSync(c.project).isDirectory())throw Error('项目目录必须是现有绝对路径');
  c.project=realpathSync(c.project);return c;
}
export function saveConfig(c) {
  validate(c);mkdirSync(home(),{recursive:true,mode:0o700});chmodSync(home(),0o700);
  const p=join(home(),'config.json');writeFileSync(p+'.tmp',JSON.stringify(c,null,2),{mode:0o600});chmodSync(p+'.tmp',0o600);renameSync(p+'.tmp',p);
}
export const readConfig=()=>validate(JSON.parse(readFileSync(join(home(),'config.json'),'utf8')));

export function safeProject(c,p){const path=realpathSync(resolve(p));if(path!==c.project)throw Error('该项目未在本机配置中授权');return path;}
