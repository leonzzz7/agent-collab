import {mkdirSync,readFileSync,writeFileSync,unlinkSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';

export function lock(home){
  mkdirSync(home,{recursive:true,mode:0o700});
  const path=join(home,'service.lock');
  // Keep this database permanently: replacing its inode would split the lock.
  const db=new DatabaseSync(join(home,'service-lock.sqlite'));
  try{
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  }catch(error){
    db.close();
    if(error.code==='ERR_SQLITE_ERROR' && /locked|busy/i.test(error.message))throw Error('协作服务已在运行');
    throw error;
  }
  try{
    let previous;
    try{previous=readFileSync(path,'utf8');}catch(error){if(error.code!=='ENOENT')throw error;}
    if(previous!==undefined){
      const pid=Number(previous);
      if(!Number.isSafeInteger(pid)||pid<=0)throw Error('服务锁无效，请在本机诊断后移除');
      let alive=true;
      try{process.kill(pid,0);}catch(error){if(error.code==='ESRCH')alive=false;else throw error;}
      if(alive){
        const result=spawnSync('ps',['-ww','-p',String(pid),'-o','command='],{encoding:'utf8'});
        if(result.status!==0)throw Error('无法核验现有服务进程，请在本机诊断');
        if(/(?:^|\/)cli\.mjs\s+start(?:\s|$)/.test(result.stdout))throw Error('协作服务已在运行');
      }
      unlinkSync(path);
    }
    const temporary=path+'.'+randomUUID()+'.tmp';
    try{
      writeFileSync(temporary,String(process.pid),{flag:'wx',mode:0o600});
      renameSync(temporary,path);
    }finally{try{unlinkSync(temporary);}catch{}}
  }catch(error){db.close();throw error;}
  let closed=false;
  const unlock=()=>{
    if(closed)return;
    closed=true;
    try{if(readFileSync(path,'utf8')===String(process.pid))unlinkSync(path);}catch{}
    db.close();
  };
  process.on('exit',unlock);
  return unlock;
}
