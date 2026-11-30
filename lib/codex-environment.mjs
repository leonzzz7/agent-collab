import {existsSync,lstatSync,realpathSync,statSync,readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute,join,relative,sep} from 'node:path';

function isolatedHome(config){
  if(!config.codexHome)return null;
  if(!isAbsolute(config.codexHome))throw Error('Codex 独立目录必须是绝对路径');
  const root=realpathSync(config.codexHome),desktop=join(homedir(),'.codex');
  const source=existsSync(desktop)?realpathSync(desktop):desktop;
  const path=relative(source,root);
  if(!path||(path!=='..'&&!path.startsWith('..'+sep)&&!isAbsolute(path)))throw Error('Codex 独立目录不能位于桌面端状态目录内');
  const stat=statSync(root);
  if(!stat.isDirectory()||(stat.mode&0o077)!==0)throw Error('Codex 独立目录需要私有目录权限 0700');
  for(const name of ['sessions','archived_sessions','locks','thread-writer-locks','sqlite','log']){
    const child=join(root,name);
    let info;
    try{info=lstatSync(child);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(info.isSymbolicLink()||!info.isDirectory())throw Error('Codex 会话和状态目录不能使用符号链接');
  }
  return root;
}

export function codexEnvironment(config={},overrides={}){
  const env={...process.env,...overrides};
  delete env.CODEX_THREAD_ID;
  const root=isolatedHome(config);
  if(root){
    env.CODEX_HOME=root;
    env.CODEX_SQLITE_HOME=join(root,'sqlite');
  }
  return env;
}

export function codexConfigArgs(config={}){
  const root=isolatedHome(config);
  // CLI overrides take precedence over the shared config.toml and environment.
  return root?['-c',`sqlite_home=${JSON.stringify(join(root,'sqlite'))}`,
    '-c',`log_dir=${JSON.stringify(join(root,'log'))}`]:[];
}

// Per-installation rules stay outside shared user instructions and releases.
// Read them on every turn, including resumed and tool-free assessment turns.
export function localAgentInstructions(config={}){
  const root=isolatedHome(config);if(!root)return '';
  const file=join(root,'AGENT_INSTRUCTIONS.md');
  if(!existsSync(file))return '';
  const stat=lstatSync(file);
  if(!stat.isFile()||(stat.mode&0o077)!==0||stat.size>16384)throw Error('分身专用指令须为私有普通文件且不超过16 KiB');
  return readFileSync(file,'utf8').trim();
}
