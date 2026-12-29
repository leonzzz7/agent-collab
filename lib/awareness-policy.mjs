import {lstatSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

// Optional per-group switch. Missing configuration enables awareness for
// already enabled groups; invalid or untrusted configuration fails closed.
export function awarenessEnabled(root,chat,onError=()=>{}){
  try{
    const path=join(root,'awareness-policy.json'),stat=lstatSync(path);
    if(!stat.isFile()||(typeof process.getuid==='function'&&stat.uid!==process.getuid())
      ||(stat.mode&0o777)!==0o600||stat.size>65536)throw Error('invalid policy');
    const value=JSON.parse(readFileSync(path,'utf8'));
    if(!value||value.version!==1||!Array.isArray(value.disabledChats)
      ||!value.disabledChats.every(id=>typeof id==='string'&&/^oc_[\w-]+$/.test(id))
      ||new Set(value.disabledChats).size!==value.disabledChats.length)throw Error('invalid policy');
    return !value.disabledChats.includes(chat);
  }catch(error){
    if(error.code==='ENOENT')return true;
    onError('群感知配置无效');return false;
  }
}
